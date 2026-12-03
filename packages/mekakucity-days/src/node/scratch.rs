//! The actor's /scratch directory: a host directory outside the journal's durable state (see docs/katsudou-external.md
//! if present, otherwise the notes dir). Child processes and native addons write there freely, so
//! - reads (read_file, stat, readdir, exists) are external ops: the journal keeps a small result ({size, sha256} for a file
//!   read, the stat or listing itself otherwise) and a replayed read re-reads the host file and verifies it, failing
//!   "scratch changed since recorded read at seq N" when it differs;
//! - writes are not journaled. They are idempotent by construction (create_new and append are refused) and run again
//!   on replay.
use crate::external::External;
use crate::invocation::with_ctx;
use crate::journal::{Step, hash_parts, hex};
use crate::node::overlay::*;
use deno_core::OpState;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::cell::{Cell, RefCell};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::rc::Rc;

fn unsupported(what: &str) -> FsError {
    FsError { os_errno: EPERM, message: format!("/scratch does not support {what}") }
}

fn io_err(error: std::io::Error) -> FsError {
    let errno = match error.raw_os_error() {
        Some(libc::ENOENT) => ENOENT,
        Some(libc::EEXIST) => EEXIST,
        Some(libc::ENOTDIR) => ENOTDIR,
        Some(libc::EISDIR) => EISDIR,
        Some(libc::ENOTEMPTY) => ENOTEMPTY,
        Some(libc::EINVAL) => EINVAL,
        Some(libc::EPERM | libc::EACCES) => EPERM,
        _ => EIO,
    };
    FsError { os_errno: errno, message: format!("{} ({})", strerror_of(errno), error) }
}

fn strerror_of(errno: i32) -> &'static str {
    match errno {
        ENOENT => "No such file or directory",
        EEXIST => "File exists",
        ENOTDIR => "Not a directory",
        EISDIR => "Is a directory",
        ENOTEMPTY => "Directory not empty",
        EINVAL => "Invalid argument",
        EPERM => "Operation not permitted",
        _ => "Input/output error",
    }
}

/// The path as the actor sees it, with . and .. resolved against the overlay's cwd.
fn actor_parts(state: &OpState, path: &str) -> Vec<String> {
    match state.try_borrow::<Rc<RefCell<Overlay>>>() {
        Some(overlay) => overlay.borrow().parts(path),
        // Worker isolates have no overlay: the path as written, so callers fail later with a JS error, never a panic.
        None => path.split('/').filter(|part| !part.is_empty()).map(str::to_owned).collect(),
    }
}

/// Maps an actor path to the host scratch directory. None: not a /scratch path (the overlay handles it).
pub(crate) fn host(state: &OpState, path: &str) -> Option<R<PathBuf>> {
    let root = state.borrow::<External>().scratch.clone()?;
    let parts = actor_parts(state, path);
    if parts.first().map(String::as_str) != Some("scratch") {
        return None;
    }
    let mut host = root.clone();
    host.extend(&parts[1..]);
    // A symlink a child process left behind must not lead out of the scratch directory.
    if let (Ok(real_root), Some(real)) = (root.canonicalize(), nearest_existing(&host)) {
        if !real.starts_with(&real_root) {
            return Some(Err(FsError { os_errno: EPERM, message: format!("{path} leaves /scratch") }));
        }
    }
    Some(Ok(host))
}

fn nearest_existing(path: &Path) -> Option<PathBuf> {
    let mut current = path.to_path_buf();
    loop {
        if let Ok(real) = current.canonicalize() {
            return Some(real);
        }
        current = current.parent()?.to_path_buf();
    }
}

/// The host directory behind an actor-fs path for a child process cwd.
pub(crate) fn host_path(state: &OpState, path: &str) -> Option<PathBuf> {
    host(state, path).and_then(Result::ok)
}

/// The normalized actor path of a /scratch path, for realpath.
pub(crate) fn realpath(state: &OpState, path: &str) -> String {
    format!("/{}", actor_parts(state, path).join("/"))
}

fn meta_of(meta: &std::fs::Metadata) -> Meta {
    let ms = |secs: i64, nanos: i64| secs * 1000 + nanos / 1_000_000;
    let mtime = ms(meta.mtime(), meta.mtime_nsec());
    Meta {
        ino: meta.ino() as i64,
        kind: if meta.is_dir() { DIR } else { FILE },
        mode: meta.permissions().mode() & 0o777,
        size: meta.len(),
        mtime_ms: mtime,
        ctime_ms: ms(meta.ctime(), meta.ctime_nsec()),
        birthtime_ms: meta.created().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map_or(mtime, |d| d.as_millis() as i64),
    }
}

fn error_value(error: &FsError) -> Value {
    json!({ "err": error.os_errno, "message": error.message })
}

fn error_of(value: &Value) -> Option<FsError> {
    let errno = value.get("err")?.as_i64()? as i32;
    Some(FsError { os_errno: errno, message: value["message"].as_str().unwrap_or("").to_owned() })
}

/// One journaled external op with a small JSON result. `live` runs unjournaled outside an action.
fn small(state: &OpState, op: &str, path: &str, live: impl FnOnce() -> R<Value>) -> R<Value> {
    let hash = hash_parts(&[op.as_bytes(), path.as_bytes()]);
    let live = Cell::new(Some(live));
    with_ctx(
        state,
        || Ok((live.take().unwrap())()),
        |ctx| match ctx.journal.begin(op, &hash)? {
            Step::Replayed(entry) => {
                let value: Value = entry.result.as_deref().and_then(|text| serde_json::from_str(text).ok()).unwrap_or(Value::Null);
                Ok(match error_of(&value) {
                    Some(error) => Err(error),
                    None => Ok(value),
                })
            }
            Step::Live => {
                let result = (live.take().unwrap())();
                let recorded = match &result {
                    Ok(value) => value.clone(),
                    Err(error) => error_value(error),
                };
                ctx.journal.append(op, hash, Some(recorded.to_string()), Vec::new());
                Ok(result)
            }
        },
    )?
}

pub(crate) fn read_file(state: &OpState, actor_path: &str, host: &Path) -> R<Vec<u8>> {
    let hash = hash_parts(&["scratch_read".as_bytes(), actor_path.as_bytes()]);
    let direct = || std::fs::read(host).map_err(io_err);
    with_ctx(state, || Ok(direct()), |ctx| match ctx.journal.begin("scratch_read", &hash)? {
        Step::Replayed(entry) => {
            let recorded: Value = entry.result.as_deref().and_then(|text| serde_json::from_str(text).ok()).unwrap_or(Value::Null);
            if let Some(error) = error_of(&recorded) {
                return Ok(Err(error));
            }
            let changed = || format!("scratch changed since recorded read at seq {}", entry.seq);
            let data = direct().map_err(|_| changed())?;
            let digest = hex(&Sha256::digest(&data));
            if recorded["size"].as_u64() != Some(data.len() as u64) || recorded["sha256"].as_str() != Some(digest.as_str()) {
                return Err(changed());
            }
            Ok(Ok(data))
        }
        Step::Live => {
            let result = direct();
            let recorded = match &result {
                Ok(data) => json!({ "size": data.len(), "sha256": hex(&Sha256::digest(data)) }),
                Err(error) => error_value(error),
            };
            ctx.journal.append("scratch_read", hash, Some(recorded.to_string()), Vec::new());
            Ok(result)
        }
    })?
}

pub(crate) fn stat(state: &OpState, actor_path: &str, host: &Path) -> R<Meta> {
    let value = small(state, "scratch_stat", actor_path, || {
        let meta = meta_of(&std::fs::metadata(host).map_err(io_err)?);
        Ok(json!({ "ino": meta.ino, "kind": meta.kind, "mode": meta.mode, "size": meta.size, "mtime": meta.mtime_ms, "ctime": meta.ctime_ms, "birth": meta.birthtime_ms }))
    })?;
    Ok(Meta {
        ino: value["ino"].as_i64().unwrap_or(0),
        kind: value["kind"].as_i64().unwrap_or(FILE),
        mode: value["mode"].as_u64().unwrap_or(0o644) as u32,
        size: value["size"].as_u64().unwrap_or(0),
        mtime_ms: value["mtime"].as_i64().unwrap_or(0),
        ctime_ms: value["ctime"].as_i64().unwrap_or(0),
        birthtime_ms: value["birth"].as_i64().unwrap_or(0),
    })
}

pub(crate) fn exists(state: &OpState, actor_path: &str, host: &Path) -> bool {
    small(state, "scratch_exists", actor_path, || Ok(json!({ "exists": host.exists() })))
        .map(|value| value["exists"].as_bool().unwrap_or(false))
        .unwrap_or(false)
}

pub(crate) fn read_dir(state: &OpState, actor_path: &str, host: &Path) -> R<Vec<Entry>> {
    let value = small(state, "scratch_readdir", actor_path, || {
        let mut entries = Vec::new();
        for entry in std::fs::read_dir(host).map_err(io_err)? {
            let entry = entry.map_err(io_err)?;
            let is_dir = entry.file_type().map_err(io_err)?.is_dir();
            entries.push((entry.file_name().to_string_lossy().into_owned(), is_dir));
        }
        entries.sort();
        Ok(json!(entries))
    })?;
    Ok(value
        .as_array()
        .map(|list| {
            list.iter()
                .map(|item| Entry { name: item[0].as_str().unwrap_or("").to_owned(), kind: if item[1].as_bool() == Some(true) { DIR } else { FILE } })
                .collect()
        })
        .unwrap_or_default())
}

/// A write must not follow a symlink a child process left in /scratch: a dangling link passes the canonicalize check in
/// host() (nothing to resolve) and open() would then create the file at the link's target, outside /scratch.
fn refuse_symlink(host: &Path) -> R<()> {
    for path in host.ancestors() {
        match std::fs::symlink_metadata(path) {
            Ok(meta) if meta.file_type().is_symlink() && (path == host || path.canonicalize().is_err()) => {
                return Err(FsError { os_errno: EPERM, message: format!("{} is a symlink; scratch writes do not follow symlinks", path.display()) });
            }
            _ => {}
        }
    }
    Ok(())
}

/// Opens for writing without following a final symlink (O_NOFOLLOW also closes the race after refuse_symlink).
fn open_nofollow(host: &Path, options: &mut std::fs::OpenOptions) -> R<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    refuse_symlink(host)?;
    options.custom_flags(libc::O_NOFOLLOW).open(host).map_err(io_err)
}

pub(crate) fn write_file(host: &Path, mode: Option<u32>, append: bool, create: bool, create_new: bool, data: &[u8]) -> R<()> {
    if append || create_new {
        return Err(unsupported("append or create_new writes (a replayed write must be idempotent)"));
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).truncate(true).create(create);
    let mut file = open_nofollow(host, &mut options)?;
    std::io::Write::write_all(&mut file, data).map_err(io_err)?;
    if let Some(mode) = mode {
        file.set_permissions(std::fs::Permissions::from_mode(mode & 0o777)).map_err(io_err)?;
    }
    Ok(())
}

pub(crate) fn mkdir(host: &Path, recursive: bool) -> R<()> {
    refuse_symlink(host)?;
    let result = if recursive { std::fs::create_dir_all(host) } else { std::fs::create_dir(host) };
    result.map_err(io_err)
}

/// A repeated remove of something already gone succeeds, so a replayed remove is idempotent.
pub(crate) fn remove(host: &Path, recursive: bool) -> R<()> {
    let result = match std::fs::symlink_metadata(host) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => Err(error),
        Ok(meta) if meta.is_dir() => if recursive { std::fs::remove_dir_all(host) } else { std::fs::remove_dir(host) },
        Ok(_) => std::fs::remove_file(host),
    };
    result.map_err(io_err)
}

pub(crate) fn rename(from: &Path, to: &Path) -> R<()> {
    refuse_symlink(from)?;
    refuse_symlink(to)?;
    std::fs::rename(from, to).map_err(io_err)
}

pub(crate) fn truncate(host: &Path, len: u64) -> R<()> {
    open_nofollow(host, std::fs::OpenOptions::new().write(true))?.set_len(len).map_err(io_err)
}

pub(crate) fn chmod(host: &Path, mode: u32) -> R<()> {
    refuse_symlink(host)?;
    std::fs::set_permissions(host, std::fs::Permissions::from_mode(mode & 0o777)).map_err(io_err)
}

pub(crate) fn utime(host: &Path, mtime_ms: i64) -> R<()> {
    let time = std::time::UNIX_EPOCH + std::time::Duration::from_millis(mtime_ms.max(0) as u64);
    open_nofollow(host, std::fs::OpenOptions::new().write(true))?.set_modified(time).map_err(io_err)
}

pub(crate) fn make_temp_unsupported<T>() -> R<T> {
    Err(unsupported("mkdtemp or mkstemp (random names would differ between replays)"))
}

pub(crate) fn open_unsupported<T>() -> R<T> {
    Err(unsupported("file descriptors; use readFile and writeFile"))
}

/// A path inside --modules: read-only host files (library code such as node-gyp-build reads its own package with fs).
pub(crate) fn module_host(state: &OpState, path: &str) -> Option<PathBuf> {
    if !path.starts_with('/') {
        return None;
    }
    state.borrow::<External>().module_path(path)
}

pub(crate) fn module_read_file(real: &Path) -> R<Vec<u8>> {
    std::fs::read(real).map_err(io_err)
}

pub(crate) fn module_stat(real: &Path) -> R<Meta> {
    Ok(meta_of(&std::fs::metadata(real).map_err(io_err)?))
}

pub(crate) fn module_read_dir(real: &Path) -> R<Vec<Entry>> {
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(real).map_err(io_err)? {
        let entry = entry.map_err(io_err)?;
        let is_dir = entry.path().is_dir();
        entries.push(Entry { name: entry.file_name().to_string_lossy().into_owned(), kind: if is_dir { DIR } else { FILE } });
    }
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(entries)
}

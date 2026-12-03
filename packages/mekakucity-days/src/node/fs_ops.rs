//! Node's fs ops over the actor's SQLite overlay (overlay.rs). Wire shapes follow deno's ext/fs and
//! ext/node/ops/fs at commit 15e499e04b45 (MIT license, Copyright 2018-2026 the Deno authors);
//! the bodies are katsudou's own. Every mutating op takes one journaled clock read for mtime/ctime.
//! Generated wrappers at the end of the file: each *_sync op and its *_async twin call one impl fn.
use crate::invocation::{journaled_clock, with_rng};
use crate::node::overlay::*;
use crate::node::scratch;
use deno_core::{JsBuffer, OpState, Resource, ResourceId, op2};
use rand_chacha::rand_core::RngCore;
use rusqlite::Connection;
use serde::Serialize;
use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::rc::Rc;

type Ov = Rc<RefCell<Overlay>>;

/// Puts the overlay, and three stdio stand-ins so the first opened fd is 3, into the isolate.
pub(crate) fn install(state: &mut OpState, connection: Rc<Connection>) -> Ov {
    let overlay = Rc::new(RefCell::new(Overlay::new(connection)));
    state.put(overlay.clone());
    for _ in 0..3 {
        state.resource_table.add(Stdio);
    }
    overlay
}

struct Stdio;
impl Resource for Stdio {
    fn name(&self) -> Cow<'_, str> {
        "stdio".into()
    }
}

struct OverlayFile {
    ino: i64,
    pos: Cell<u64>,
    readable: bool,
    writable: bool,
    append: bool,
}
impl Resource for OverlayFile {
    fn name(&self) -> Cow<'_, str> {
        "overlayFile".into()
    }
}

struct DirIter(RefCell<VecDeque<DirEntry>>);
impl Resource for DirIter {
    fn name(&self) -> Cow<'_, str> {
        "overlayDir".into()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    name: String,
    is_file: bool,
    is_directory: bool,
    is_symlink: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatInfo {
    is_file: bool,
    is_directory: bool,
    is_symlink: bool,
    size: f64,
    mtime_set: bool,
    mtime: f64,
    atime_set: bool,
    atime: f64,
    birthtime_set: bool,
    birthtime: f64,
    ctime_set: bool,
    ctime: f64,
    dev: f64,
    ino_set: bool,
    ino: f64,
    mode: u32,
    nlink_set: bool,
    nlink: f64,
    uid: u32,
    gid: u32,
    rdev: f64,
    blksize: f64,
    blocks_set: bool,
    blocks: f64,
    is_block_device: bool,
    is_char_device: bool,
    is_fifo: bool,
    is_socket: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeFsStat {
    is_file: bool,
    is_directory: bool,
    is_symlink: bool,
    size: f64,
    mtime_ms: Option<f64>,
    atime_ms: Option<f64>,
    birthtime_ms: Option<f64>,
    ctime_ms: Option<f64>,
    dev: f64,
    ino: f64,
    mode: u32,
    nlink: f64,
    uid: u32,
    gid: u32,
    rdev: f64,
    blksize: f64,
    blocks: f64,
    is_block_device: bool,
    is_char_device: bool,
    is_fifo: bool,
    is_socket: bool,
}

/// The actor's filesystem overlay. Worker isolates have none: fs calls there fail with a JS error (ENOSYS), never a panic.
fn ov(state: &OpState) -> R<Ov> {
    state.try_borrow::<Ov>().cloned().ok_or_else(|| FsError {
        os_errno: ENOSYS,
        message: "node:fs is not available in Worker mode (no filesystem overlay)".to_owned(),
    })
}

fn clock(state: &OpState) -> R<i64> {
    ov(state)?;
    Ok(journaled_clock(state)?)
}

fn mode_bits(meta: &Meta) -> u32 {
    (if meta.kind == DIR { 0o040000 } else { 0o100000 }) | meta.mode
}

fn stat_info(meta: &Meta) -> StatInfo {
    StatInfo {
        is_file: meta.kind == FILE,
        is_directory: meta.kind == DIR,
        is_symlink: false,
        size: meta.size as f64,
        mtime_set: true,
        mtime: meta.mtime_ms as f64,
        atime_set: true,
        atime: meta.mtime_ms as f64,
        birthtime_set: true,
        birthtime: meta.birthtime_ms as f64,
        ctime_set: true,
        ctime: meta.ctime_ms as f64,
        dev: 1.0,
        ino_set: true,
        ino: meta.ino as f64,
        mode: mode_bits(meta),
        nlink_set: true,
        nlink: 1.0,
        uid: 0,
        gid: 0,
        rdev: 0.0,
        blksize: 4096.0,
        blocks_set: true,
        blocks: meta.size.div_ceil(512) as f64,
        is_block_device: false,
        is_char_device: false,
        is_fifo: false,
        is_socket: false,
    }
}

fn node_stat(meta: &Meta) -> NodeFsStat {
    NodeFsStat {
        is_file: meta.kind == FILE,
        is_directory: meta.kind == DIR,
        is_symlink: false,
        size: meta.size as f64,
        mtime_ms: Some(meta.mtime_ms as f64),
        atime_ms: Some(meta.mtime_ms as f64),
        birthtime_ms: Some(meta.birthtime_ms as f64),
        ctime_ms: Some(meta.ctime_ms as f64),
        dev: 1.0,
        ino: meta.ino as f64,
        mode: mode_bits(meta),
        nlink: 1.0,
        uid: 0,
        gid: 0,
        rdev: 0.0,
        blksize: 4096.0,
        blocks: meta.size.div_ceil(512) as f64,
        is_block_device: false,
        is_char_device: false,
        is_fifo: false,
        is_socket: false,
    }
}

/// The wire format of op_fs_stat_sync: 28 values as (low, high) u32 pairs, in the order of
/// 30_fs.js createByteStruct; a "set" flag precedes each optional value as its own pair.
fn write_stat(meta: &Meta, buffer: &mut [u32]) {
    let info = stat_info(meta);
    let mut at = 0;
    let mut put = |value: u64| {
        buffer[at] = value as u32;
        buffer[at + 1] = (value >> 32) as u32;
        at += 2;
    };
    put(info.is_file as u64);
    put(info.is_directory as u64);
    put(info.is_symlink as u64);
    put(info.size as u64);
    for time in [info.mtime, info.atime, info.birthtime, info.ctime] {
        put(1);
        put(time as i64 as u64);
    }
    put(info.dev as u64);
    put(1);
    put(info.ino as u64);
    put(info.mode as u64);
    put(1);
    put(info.nlink as u64);
    put(0);
    put(0);
    put(info.rdev as u64);
    put(info.blksize as u64);
    put(1);
    put(info.blocks as u64);
    put(0);
    put(0);
    put(0);
    put(0);
}

fn dir_entries(state: &OpState, path: &str) -> R<VecDeque<DirEntry>> {
    let entries = match scratch::host(state, path) {
        Some(host) => scratch::read_dir(state, &scratch::realpath(state, path), &host?)?,
        None => match scratch::module_host(state, path) {
            Some(real) => scratch::module_read_dir(&real)?,
            None => ov(state)?.borrow().read_dir(path)?,
        },
    };
    Ok(entries
        .into_iter()
        .map(|entry| DirEntry { name: entry.name, is_file: entry.kind == FILE, is_directory: entry.kind == DIR, is_symlink: false })
        .collect())
}

fn file_of(state: &OpState, fd: i32) -> R<Rc<OverlayFile>> {
    state.resource_table.get::<OverlayFile>(fd as u32).or_else(|_| err(EBADF))
}

fn temp_name(state: &OpState) -> String {
    const CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let mut raw = [0u8; 6];
    with_rng(state, |rng| rng.fill_bytes(&mut raw));
    raw.iter().map(|byte| CHARS[*byte as usize % CHARS.len()] as char).collect()
}

fn ms(secs: i64, nanos: u32) -> i64 {
    secs * 1000 + (nanos / 1_000_000) as i64
}

fn cwd_impl(state: &mut OpState) -> R<String> {
    Ok(ov(state)?.borrow().cwd())
}

fn chdir_impl(state: &mut OpState, dir: &str) -> R<()> {
    ov(state)?.borrow_mut().chdir(dir)
}

fn umask_impl(state: &mut OpState, mask: Option<u32>) -> R<u32> {
    Ok(ov(state)?.borrow_mut().umask(mask))
}

fn stat_meta(state: &OpState, path: &str) -> R<Meta> {
    match scratch::host(state, path) {
        Some(host) => scratch::stat(state, &scratch::realpath(state, path), &host?),
        None => match scratch::module_host(state, path) {
            Some(real) => scratch::module_stat(&real),
            None => ov(state)?.borrow().stat(path),
        },
    }
}

fn stat_impl(state: &mut OpState, path: &str) -> R<StatInfo> {
    Ok(stat_info(&stat_meta(state, path)?))
}

fn read_file_impl(state: &mut OpState, path: &str) -> R<Vec<u8>> {
    if let Some(host) = scratch::host(state, path) {
        return scratch::read_file(state, &scratch::realpath(state, path), &host?);
    }
    if let Some(real) = scratch::module_host(state, path) {
        return scratch::module_read_file(&real);
    }
    ov(state)?.borrow().read_file(path)
}

fn read_file_text_impl(state: &mut OpState, path: &str) -> R<String> {
    String::from_utf8(read_file_impl(state, path)?)
        .map_err(|_| FsError { os_errno: EINVAL, message: "stream did not contain valid UTF-8".to_owned() })
}

fn write_file_impl(state: &mut OpState, path: &str, mode: Option<u32>, append: bool, create: bool, create_new: bool, data: &[u8]) -> R<()> {
    if let Some(host) = scratch::host(state, path) {
        return scratch::write_file(&host?, mode, append, create, create_new, data);
    }
    let now = clock(state)?;
    ov(state)?.borrow_mut().write_file(path, data, append, create, create_new, mode, now)
}

fn mkdir_impl(state: &mut OpState, path: &str, recursive: bool, mode: Option<u32>) -> R<()> {
    if let Some(host) = scratch::host(state, path) {
        return scratch::mkdir(&host?, recursive);
    }
    let now = clock(state)?;
    ov(state)?.borrow_mut().mkdir(path, recursive, mode, now)
}

fn remove_impl(state: &mut OpState, path: &str, recursive: bool) -> R<()> {
    if let Some(host) = scratch::host(state, path) {
        return scratch::remove(&host?, recursive);
    }
    let now = clock(state)?;
    ov(state)?.borrow_mut().remove(path, recursive, now)
}

fn rename_impl(state: &mut OpState, from: &str, to: &str) -> R<()> {
    match (scratch::host(state, from), scratch::host(state, to)) {
        (Some(from), Some(to)) => return scratch::rename(&from?, &to?),
        (None, None) => {}
        _ => return Err(FsError { os_errno: EINVAL, message: "cannot rename between /scratch and the actor filesystem; copy it".to_owned() }),
    }
    let now = clock(state)?;
    ov(state)?.borrow_mut().rename(from, to, now)
}

fn copy_file_impl(state: &mut OpState, from: &str, to: &str) -> R<()> {
    if scratch::host(state, from).is_some() || scratch::host(state, to).is_some() {
        let data = read_file_impl(state, from)?;
        return write_file_impl(state, to, None, false, true, false, &data);
    }
    let now = clock(state)?;
    ov(state)?.borrow_mut().copy_file(from, to, now)
}

fn read_dir_impl(state: &mut OpState, path: &str) -> R<Vec<DirEntry>> {
    Ok(dir_entries(state, path)?.into())
}

fn read_dir_open_impl(state: &mut OpState, path: &str) -> R<u32> {
    let entries = dir_entries(state, path)?;
    Ok(state.resource_table.add(DirIter(RefCell::new(entries))))
}

fn read_dir_next_impl(state: &mut OpState, rid: u32) -> R<Option<DirEntry>> {
    let iter = state.resource_table.get::<DirIter>(rid).or_else(|_| err(EBADF))?;
    Ok(iter.0.borrow_mut().pop_front())
}

fn realpath_impl(state: &mut OpState, path: &str) -> R<String> {
    if scratch::host(state, path).is_some() {
        return Ok(scratch::realpath(state, path));
    }
    if let Some(real) = scratch::module_host(state, path) {
        return Ok(real.to_string_lossy().into_owned());
    }
    ov(state)?.borrow().realpath(path)
}

fn truncate_impl(state: &mut OpState, path: &str, len: u64) -> R<()> {
    if let Some(host) = scratch::host(state, path) {
        return scratch::truncate(&host?, len);
    }
    let now = clock(state)?;
    ov(state)?.borrow_mut().truncate(path, len, now)
}

fn chmod_impl(state: &mut OpState, path: &str, mode: u32) -> R<()> {
    if let Some(host) = scratch::host(state, path) {
        return scratch::chmod(&host?, mode);
    }
    let now = clock(state)?;
    ov(state)?.borrow_mut().chmod(path, mode, now)
}

fn utime_impl(state: &mut OpState, path: &str, atime_secs: i64, atime_nanos: u32, mtime_secs: i64, mtime_nanos: u32) -> R<()> {
    let _ = ms(atime_secs, atime_nanos);
    if let Some(host) = scratch::host(state, path) {
        return scratch::utime(&host?, ms(mtime_secs, mtime_nanos));
    }
    let now = clock(state)?;
    ov(state)?.borrow_mut().utime(path, ms(mtime_secs, mtime_nanos), now)
}

fn make_temp_impl(state: &mut OpState, dir: Option<String>, prefix: Option<String>, suffix: Option<String>, is_dir: bool) -> R<String> {
    if dir.as_deref().is_some_and(|dir| scratch::host(state, dir).is_some()) {
        return scratch::make_temp_unsupported();
    }
    let now = clock(state)?;
    let overlay = ov(state)?;
    let base = match dir {
        Some(dir) => dir,
        None => {
            overlay.borrow_mut().ensure_dir("/tmp", now)?;
            "/tmp".to_owned()
        }
    };
    let full_prefix = format!("{}/{}", base.trim_end_matches('/'), prefix.unwrap_or_default());
    let state: &OpState = state;
    overlay.borrow_mut().make_temp(&full_prefix, &suffix.unwrap_or_default(), is_dir, now, || temp_name(state))
}

fn make_temp_dir_impl(state: &mut OpState, dir: Option<String>, prefix: Option<String>, suffix: Option<String>) -> R<String> {
    make_temp_impl(state, dir, prefix, suffix, true)
}

fn make_temp_file_impl(state: &mut OpState, dir: Option<String>, prefix: Option<String>, suffix: Option<String>) -> R<String> {
    make_temp_impl(state, dir, prefix, suffix, false)
}

fn exists_impl(state: &mut OpState, path: &str) -> R<bool> {
    if let Some(host) = scratch::host(state, path) {
        return Ok(host.map(|host| scratch::exists(state, &scratch::realpath(state, path), &host)).unwrap_or(false));
    }
    if let Some(real) = scratch::module_host(state, path) {
        return Ok(real.exists());
    }
    Ok(ov(state)?.borrow().exists(path))
}

fn mkdtemp_impl(state: &mut OpState, prefix: &str) -> R<String> {
    if scratch::host(state, prefix).is_some() {
        return scratch::make_temp_unsupported();
    }
    let now = clock(state)?;
    let overlay = ov(state)?;
    let state: &OpState = state;
    overlay.borrow_mut().make_temp(prefix, "", true, now, || temp_name(state))
}

fn rmdir_impl(state: &mut OpState, path: &str) -> R<()> {
    if let Some(host) = scratch::host(state, path) {
        return scratch::remove(&host?, false);
    }
    let now = clock(state)?;
    ov(state)?.borrow_mut().rmdir(path, now)
}

const O_ACCMODE: i32 = 3;
const O_WRONLY: i32 = 1;
const O_CREAT: i32 = 64;
const O_EXCL: i32 = 128;
const O_TRUNC: i32 = 512;
const O_APPEND: i32 = 1024;

fn open_impl(state: &mut OpState, path: &str, flags: i32, mode: i32) -> R<i32> {
    if scratch::host(state, path).is_some() {
        return scratch::open_unsupported();
    }
    let access = flags & O_ACCMODE;
    let writable = access != 0;
    let readable = access != O_WRONLY;
    let create = flags & O_CREAT != 0;
    let truncate = flags & O_TRUNC != 0;
    // Only an open that can change the filesystem reads the journaled clock.
    let now = if create || (truncate && writable) { clock(state)? } else { 0 };
    let ino = ov(state)?.borrow_mut().open_file(path, writable, create, flags & O_EXCL != 0, truncate, Some(mode as u32), now)?;
    let file = OverlayFile { ino, pos: Cell::new(0), readable, writable, append: flags & O_APPEND != 0 };
    Ok(state.resource_table.add(file) as i32)
}

fn close_impl(state: &mut OpState, fd: i32) -> R<()> {
    state.resource_table.close(fd as u32).or_else(|_| err(EBADF))
}

fn read_impl(state: &mut OpState, fd: i32, buffer: &mut [u8], position: i64) -> R<u32> {
    let file = file_of(state, fd)?;
    if !file.readable {
        return err(EBADF);
    }
    let start = if position < 0 { file.pos.get() } else { position as u64 };
    let data = ov(state)?.borrow().read_at(file.ino, start, buffer.len())?;
    buffer[..data.len()].copy_from_slice(&data);
    if position < 0 {
        file.pos.set(start + data.len() as u64);
    }
    Ok(data.len() as u32)
}

fn write_impl(state: &mut OpState, fd: i32, data: &[u8], position: i64) -> R<u32> {
    let file = file_of(state, fd)?;
    if !file.writable {
        return err(EBADF);
    }
    let now = clock(state)?;
    let at = if file.append { None } else if position < 0 { Some(file.pos.get()) } else { Some(position as u64) };
    let (written, end) = ov(state)?.borrow_mut().write_at(file.ino, at, data, now)?;
    if position < 0 {
        file.pos.set(end);
    }
    Ok(written as u32)
}

fn seek_impl(state: &mut OpState, fd: i32, offset: i64, whence: i32) -> R<u64> {
    let file = file_of(state, fd)?;
    let base = match whence {
        0 => 0,
        1 => file.pos.get() as i64,
        2 => ov(state)?.borrow().file_meta(file.ino)?.size as i64,
        _ => return err(EINVAL),
    };
    let target = base + offset;
    if target < 0 {
        return err(EINVAL);
    }
    file.pos.set(target as u64);
    Ok(target as u64)
}

fn fstat_impl(state: &mut OpState, fd: i32) -> R<NodeFsStat> {
    let file = file_of(state, fd)?;
    Ok(node_stat(&ov(state)?.borrow().file_meta(file.ino)?))
}

fn ftruncate_impl(state: &mut OpState, fd: i32, len: i64) -> R<()> {
    let file = file_of(state, fd)?;
    let now = clock(state)?;
    ov(state)?.borrow_mut().truncate_ino(file.ino, len.max(0) as u64, now)
}

/// Durability is the commit's one fsync, so an explicit fsync inside the action has nothing to do.
fn fsync_impl(state: &mut OpState, fd: i32) -> R<()> {
    file_of(state, fd).map(|_| ())
}

fn fchmod_impl(state: &mut OpState, fd: i32, mode: u32) -> R<()> {
    let file = file_of(state, fd)?;
    let now = clock(state)?;
    ov(state)?.borrow_mut().chmod_ino(file.ino, mode, now)
}

fn fchown_impl(state: &mut OpState, fd: i32, _uid: i32, _gid: i32) -> R<()> {
    file_of(state, fd).map(|_| ())
}

fn futimes_impl(state: &mut OpState, fd: i32, atime_secs: i64, atime_nanos: i32, mtime_secs: i64, mtime_nanos: i32) -> R<()> {
    let _ = ms(atime_secs, atime_nanos as u32);
    let file = file_of(state, fd)?;
    let now = clock(state)?;
    ov(state)?.borrow_mut().utime_ino(file.ino, ms(mtime_secs, mtime_nanos as u32), now)
}

fn read_file_fd_impl(state: &mut OpState, fd: i32) -> R<Vec<u8>> {
    let file = file_of(state, fd)?;
    let size = ov(state)?.borrow().file_meta(file.ino)?.size as usize;
    let data = ov(state)?.borrow().read_at(file.ino, file.pos.get(), size)?;
    file.pos.set(file.pos.get() + data.len() as u64);
    Ok(data)
}

#[op2]
#[buffer]
pub fn op_fs_read_file_sync(state: &mut OpState, #[string] path: &str, #[smi] flags: Option<i32>) -> Result<Vec<u8>, FsError> {
    read_file_impl(state, path)
}

#[op2(async(deferred))]
#[buffer]
pub async fn op_fs_read_file_async(state: Rc<RefCell<OpState>>, #[string] path: String, #[smi] cancel_rid: Option<ResourceId>, #[smi] flags: Option<i32>) -> Result<Vec<u8>, FsError> {
    let mut state = state.borrow_mut();
    read_file_impl(&mut state, &path)
}

#[op2]
#[string]
pub fn op_fs_read_file_text_sync(state: &mut OpState, #[string] path: &str) -> Result<String, FsError> {
    read_file_text_impl(state, path)
}

#[op2(async(deferred))]
#[string]
pub async fn op_fs_read_file_text_async(state: Rc<RefCell<OpState>>, #[string] path: String, #[smi] cancel_rid: Option<ResourceId>) -> Result<String, FsError> {
    let mut state = state.borrow_mut();
    read_file_text_impl(&mut state, &path)
}

#[op2]
pub fn op_fs_write_file_sync(state: &mut OpState, #[string] path: &str, mode: Option<u32>, append: bool, create: bool, create_new: bool, #[buffer] data: &[u8]) -> Result<(), FsError> {
    write_file_impl(state, path, mode, append, create, create_new, data)
}

#[op2(async(deferred))]
pub async fn op_fs_write_file_async(state: Rc<RefCell<OpState>>, #[string] path: String, mode: Option<u32>, append: bool, create: bool, create_new: bool, #[buffer] data: JsBuffer, #[smi] cancel_rid: Option<ResourceId>) -> Result<(), FsError> {
    let mut state = state.borrow_mut();
    write_file_impl(&mut state, &path, mode, append, create, create_new, &data)
}

#[op2]
pub fn op_fs_mkdir_sync(state: &mut OpState, #[string] path: &str, recursive: bool, mode: Option<u32>) -> Result<(), FsError> {
    mkdir_impl(state, path, recursive, mode)
}

#[op2(async(deferred))]
pub async fn op_fs_mkdir_async(state: Rc<RefCell<OpState>>, #[string] path: String, recursive: bool, mode: Option<u32>) -> Result<(), FsError> {
    let mut state = state.borrow_mut();
    mkdir_impl(&mut state, &path, recursive, mode)
}

#[op2(nofast)]
pub fn op_fs_remove_sync(state: &mut OpState, #[string] path: &str, recursive: bool) -> Result<(), FsError> {
    remove_impl(state, path, recursive)
}

#[op2(async(deferred), nofast)]
pub async fn op_fs_remove_async(state: Rc<RefCell<OpState>>, #[string] path: String, recursive: bool) -> Result<(), FsError> {
    let mut state = state.borrow_mut();
    remove_impl(&mut state, &path, recursive)
}

#[op2(nofast)]
pub fn op_fs_rename_sync(state: &mut OpState, #[string] old: &str, #[string] new: &str) -> Result<(), FsError> {
    rename_impl(state, old, new)
}

#[op2(async(deferred), nofast)]
pub async fn op_fs_rename_async(state: Rc<RefCell<OpState>>, #[string] old: String, #[string] new: String) -> Result<(), FsError> {
    let mut state = state.borrow_mut();
    rename_impl(&mut state, &old, &new)
}

#[op2(nofast)]
pub fn op_fs_copy_file_sync(state: &mut OpState, #[string] from: &str, #[string] to: &str) -> Result<(), FsError> {
    copy_file_impl(state, from, to)
}

#[op2(async(deferred), nofast)]
pub async fn op_fs_copy_file_async(state: Rc<RefCell<OpState>>, #[string] from: String, #[string] to: String) -> Result<(), FsError> {
    let mut state = state.borrow_mut();
    copy_file_impl(&mut state, &from, &to)
}

#[op2]
#[serde]
pub fn op_fs_read_dir_sync(state: &mut OpState, #[string] path: &str) -> Result<Vec<DirEntry>, FsError> {
    read_dir_impl(state, path)
}

#[op2(async(deferred), nofast)]
#[smi]
pub async fn op_fs_read_dir_async(state: Rc<RefCell<OpState>>, #[string] path: String) -> Result<u32, FsError> {
    let mut state = state.borrow_mut();
    read_dir_open_impl(&mut state, &path)
}

#[op2(async(deferred), nofast)]
#[serde]
pub async fn op_fs_read_dir_async_next(state: Rc<RefCell<OpState>>, #[smi] rid: u32) -> Result<Option<DirEntry>, FsError> {
    let mut state = state.borrow_mut();
    read_dir_next_impl(&mut state, rid)
}

#[op2]
#[string]
pub fn op_fs_realpath_sync(state: &mut OpState, #[string] path: &str) -> Result<String, FsError> {
    realpath_impl(state, path)
}

#[op2(async(deferred), nofast)]
#[string]
pub async fn op_fs_realpath_async(state: Rc<RefCell<OpState>>, #[string] path: String) -> Result<String, FsError> {
    let mut state = state.borrow_mut();
    realpath_impl(&mut state, &path)
}

#[op2(nofast)]
pub fn op_fs_truncate_sync(state: &mut OpState, #[string] path: &str, #[number] len: u64) -> Result<(), FsError> {
    truncate_impl(state, path, len)
}

#[op2(async(deferred), nofast)]
pub async fn op_fs_truncate_async(state: Rc<RefCell<OpState>>, #[string] path: String, #[number] len: u64) -> Result<(), FsError> {
    let mut state = state.borrow_mut();
    truncate_impl(&mut state, &path, len)
}

#[op2(nofast)]
pub fn op_fs_chmod_sync(state: &mut OpState, #[string] path: &str, mode: u32) -> Result<(), FsError> {
    chmod_impl(state, path, mode)
}

#[op2(async(deferred), nofast)]
pub async fn op_fs_chmod_async(state: Rc<RefCell<OpState>>, #[string] path: String, mode: u32) -> Result<(), FsError> {
    let mut state = state.borrow_mut();
    chmod_impl(&mut state, &path, mode)
}

#[op2(nofast)]
pub fn op_fs_utime_sync(state: &mut OpState, #[string] path: &str, #[number] atime_secs: i64, #[smi] atime_nanos: u32, #[number] mtime_secs: i64, #[smi] mtime_nanos: u32) -> Result<(), FsError> {
    utime_impl(state, path, atime_secs, atime_nanos, mtime_secs, mtime_nanos)
}

#[op2(async(deferred), nofast)]
pub async fn op_fs_utime_async(state: Rc<RefCell<OpState>>, #[string] path: String, #[number] atime_secs: i64, #[smi] atime_nanos: u32, #[number] mtime_secs: i64, #[smi] mtime_nanos: u32) -> Result<(), FsError> {
    let mut state = state.borrow_mut();
    utime_impl(&mut state, &path, atime_secs, atime_nanos, mtime_secs, mtime_nanos)
}

#[op2]
#[string]
pub fn op_fs_make_temp_dir_sync(state: &mut OpState, #[string] dir: Option<String>, #[string] prefix: Option<String>, #[string] suffix: Option<String>) -> Result<String, FsError> {
    make_temp_dir_impl(state, dir, prefix, suffix)
}

#[op2(async(deferred))]
#[string]
pub async fn op_fs_make_temp_dir_async(state: Rc<RefCell<OpState>>, #[string] dir: Option<String>, #[string] prefix: Option<String>, #[string] suffix: Option<String>) -> Result<String, FsError> {
    let mut state = state.borrow_mut();
    make_temp_dir_impl(&mut state, dir, prefix, suffix)
}

#[op2]
#[string]
pub fn op_fs_make_temp_file_sync(state: &mut OpState, #[string] dir: Option<String>, #[string] prefix: Option<String>, #[string] suffix: Option<String>) -> Result<String, FsError> {
    make_temp_file_impl(state, dir, prefix, suffix)
}

#[op2(async(deferred))]
#[string]
pub async fn op_fs_make_temp_file_async(state: Rc<RefCell<OpState>>, #[string] dir: Option<String>, #[string] prefix: Option<String>, #[string] suffix: Option<String>) -> Result<String, FsError> {
    let mut state = state.borrow_mut();
    make_temp_file_impl(&mut state, dir, prefix, suffix)
}

#[op2(async(deferred), nofast)]
#[serde]
pub async fn op_fs_stat_async(state: Rc<RefCell<OpState>>, #[string] path: String) -> Result<StatInfo, FsError> {
    let mut state = state.borrow_mut();
    stat_impl(&mut state, &path)
}

#[op2(async(deferred), nofast)]
#[serde]
pub async fn op_fs_lstat_async(state: Rc<RefCell<OpState>>, #[string] path: String) -> Result<StatInfo, FsError> {
    let mut state = state.borrow_mut();
    stat_impl(&mut state, &path)
}

#[op2(nofast)]
#[smi]
pub fn op_node_open_sync(state: &mut OpState, #[string] path: &str, #[smi] flags: i32, #[smi] mode: i32) -> Result<i32, FsError> {
    open_impl(state, path, flags, mode)
}

#[op2(async(deferred), nofast)]
#[smi]
pub async fn op_node_open(state: Rc<RefCell<OpState>>, #[string] path: String, #[smi] flags: i32, #[smi] mode: i32) -> Result<i32, FsError> {
    let mut state = state.borrow_mut();
    open_impl(&mut state, &path, flags, mode)
}

#[op2(async(deferred))]
#[smi]
pub async fn op_node_fs_read_deferred(state: Rc<RefCell<OpState>>, #[smi] fd: i32, #[buffer] mut buffer: JsBuffer, #[bigint] position: i64) -> Result<u32, FsError> {
    let mut state = state.borrow_mut();
    read_impl(&mut state, fd, &mut buffer, position)
}

#[op2(nofast)]
#[smi]
pub fn op_node_fs_read_sync(state: &mut OpState, #[smi] fd: i32, #[buffer] buffer: &mut [u8], #[bigint] position: i64) -> Result<u32, FsError> {
    read_impl(state, fd, buffer, position)
}

#[op2(nofast)]
#[smi]
pub fn op_node_fs_write_sync(state: &mut OpState, #[smi] fd: i32, #[buffer] data: &[u8], #[number] position: i64) -> Result<u32, FsError> {
    write_impl(state, fd, data, position)
}

#[op2(async(deferred))]
#[smi]
pub async fn op_node_fs_write_deferred(state: Rc<RefCell<OpState>>, #[smi] fd: i32, #[buffer] data: JsBuffer, #[number] position: i64) -> Result<u32, FsError> {
    let mut state = state.borrow_mut();
    write_impl(&mut state, fd, &data, position)
}

#[op2(nofast)]
#[number]
pub fn op_node_fs_seek_sync(state: &mut OpState, #[smi] fd: i32, #[number] offset: i64, #[smi] whence: i32) -> Result<u64, FsError> {
    seek_impl(state, fd, offset, whence)
}

#[op2(nofast)]
pub fn op_node_fs_close(state: &mut OpState, #[smi] fd: i32) -> Result<(), FsError> {
    close_impl(state, fd)
}

#[op2]
#[serde]
pub fn op_node_fs_fstat_sync(state: &mut OpState, #[smi] fd: i32) -> Result<NodeFsStat, FsError> {
    fstat_impl(state, fd)
}

#[op2(async(deferred), nofast)]
#[serde]
pub async fn op_node_fs_fstat(state: Rc<RefCell<OpState>>, #[smi] fd: i32) -> Result<NodeFsStat, FsError> {
    let mut state = state.borrow_mut();
    fstat_impl(&mut state, fd)
}

#[op2(nofast)]
pub fn op_node_fs_fsync_sync(state: &mut OpState, #[smi] fd: i32) -> Result<(), FsError> {
    fsync_impl(state, fd)
}

#[op2(async(deferred), nofast)]
pub async fn op_node_fs_fsync(state: Rc<RefCell<OpState>>, #[smi] fd: i32) -> Result<(), FsError> {
    let mut state = state.borrow_mut();
    fsync_impl(&mut state, fd)
}

#[op2(nofast)]
pub fn op_node_fs_fdatasync_sync(state: &mut OpState, #[smi] fd: i32) -> Result<(), FsError> {
    fsync_impl(state, fd)
}

#[op2(async(deferred), nofast)]
pub async fn op_node_fs_fdatasync(state: Rc<RefCell<OpState>>, #[smi] fd: i32) -> Result<(), FsError> {
    let mut state = state.borrow_mut();
    fsync_impl(&mut state, fd)
}

#[op2]
#[buffer]
pub fn op_node_fs_read_file_sync(state: &mut OpState, #[smi] fd: i32) -> Result<Vec<u8>, FsError> {
    read_file_fd_impl(state, fd)
}

#[op2(nofast)]
pub fn op_node_fs_ftruncate_sync(state: &mut OpState, #[smi] fd: i32, #[number] len: i64) -> Result<(), FsError> {
    ftruncate_impl(state, fd, len)
}

#[op2(async(deferred), nofast)]
pub async fn op_node_fs_ftruncate(state: Rc<RefCell<OpState>>, #[smi] fd: i32, #[number] len: i64) -> Result<(), FsError> {
    let mut state = state.borrow_mut();
    ftruncate_impl(&mut state, fd, len)
}

#[op2(nofast)]
pub fn op_node_fs_fchmod_sync(state: &mut OpState, #[smi] fd: i32, mode: u32) -> Result<(), FsError> {
    fchmod_impl(state, fd, mode)
}

#[op2(async(deferred), nofast)]
pub async fn op_node_fs_fchmod(state: Rc<RefCell<OpState>>, #[smi] fd: i32, mode: u32) -> Result<(), FsError> {
    let mut state = state.borrow_mut();
    fchmod_impl(&mut state, fd, mode)
}

#[op2(nofast)]
pub fn op_node_fs_fchown_sync(state: &mut OpState, #[smi] fd: i32, uid: i32, gid: i32) -> Result<(), FsError> {
    fchown_impl(state, fd, uid, gid)
}

#[op2(async(deferred), nofast)]
pub async fn op_node_fs_fchown(state: Rc<RefCell<OpState>>, #[smi] fd: i32, uid: i32, gid: i32) -> Result<(), FsError> {
    let mut state = state.borrow_mut();
    fchown_impl(&mut state, fd, uid, gid)
}

#[op2(nofast)]
pub fn op_node_fs_futimes_sync(state: &mut OpState, #[smi] fd: i32, #[number] atime_secs: i64, #[smi] atime_nanos: i32, #[number] mtime_secs: i64, #[smi] mtime_nanos: i32) -> Result<(), FsError> {
    futimes_impl(state, fd, atime_secs, atime_nanos, mtime_secs, mtime_nanos)
}

#[op2(async(deferred), nofast)]
pub async fn op_node_fs_futimes(state: Rc<RefCell<OpState>>, #[smi] fd: i32, #[number] atime_secs: i64, #[smi] atime_nanos: i32, #[number] mtime_secs: i64, #[smi] mtime_nanos: i32) -> Result<(), FsError> {
    let mut state = state.borrow_mut();
    futimes_impl(&mut state, fd, atime_secs, atime_nanos, mtime_secs, mtime_nanos)
}

#[op2(nofast)]
pub fn op_node_fs_exists_sync(state: &mut OpState, #[string] path: &str) -> Result<bool, FsError> {
    exists_impl(state, path)
}

#[op2(async(deferred), nofast)]
pub async fn op_node_fs_exists(state: Rc<RefCell<OpState>>, #[string] path: String) -> Result<bool, FsError> {
    let mut state = state.borrow_mut();
    exists_impl(&mut state, &path)
}

#[op2(nofast)]
pub fn op_node_rmdir_sync(state: &mut OpState, #[string] path: &str) -> Result<(), FsError> {
    rmdir_impl(state, path)
}

#[op2(async(deferred), nofast)]
pub async fn op_node_rmdir(state: Rc<RefCell<OpState>>, #[string] path: String) -> Result<(), FsError> {
    let mut state = state.borrow_mut();
    rmdir_impl(&mut state, &path)
}

#[op2]
#[string]
pub fn op_node_mkdtemp_sync(state: &mut OpState, #[string] prefix: &str) -> Result<String, FsError> {
    mkdtemp_impl(state, prefix)
}

#[op2(async(deferred), nofast)]
#[string]
pub async fn op_node_mkdtemp(state: Rc<RefCell<OpState>>, #[string] prefix: String) -> Result<String, FsError> {
    let mut state = state.borrow_mut();
    mkdtemp_impl(&mut state, &prefix)
}

#[op2]
#[string]
pub fn op_fs_cwd(state: &mut OpState) -> Result<String, FsError> {
    cwd_impl(state)
}

#[op2(nofast)]
pub fn op_fs_chdir(state: &mut OpState, #[string] dir: &str) -> Result<(), FsError> {
    chdir_impl(state, dir)
}

#[op2]
pub fn op_fs_umask(state: &mut OpState, mask: Option<u32>) -> Result<u32, FsError> {
    umask_impl(state, mask)
}

#[op2(nofast)]
pub fn op_fs_stat_sync(state: &mut OpState, #[string] path: &str, #[buffer] buffer: &mut [u32]) -> Result<(), FsError> {
    write_stat(&stat_meta(state, path)?, buffer);
    Ok(())
}

#[op2(nofast)]
pub fn op_fs_lstat_sync(state: &mut OpState, #[string] path: &str, #[buffer] buffer: &mut [u32]) -> Result<(), FsError> {
    write_stat(&stat_meta(state, path)?, buffer);
    Ok(())
}

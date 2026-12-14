//! The actor's filesystem: a SQLite delta in the actor's own db file. Mutations run inside the one
//! transaction that Store::commit finishes together with the @state snapshot, so a failed action
//! leaves no file change and a crash leaves none either (the rollback journal discards it).
use rusqlite::{Connection, OptionalExtension, params};
use std::rc::Rc;

pub(crate) const ROOT: i64 = 1;
pub(crate) const FILE: i64 = 0;
pub(crate) const DIR: i64 = 1;

pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS fs_node (
    ino INTEGER PRIMARY KEY,
    kind INTEGER NOT NULL,
    mode INTEGER NOT NULL,
    size INTEGER NOT NULL,
    mtime_ms INTEGER NOT NULL,
    ctime_ms INTEGER NOT NULL,
    birthtime_ms INTEGER NOT NULL,
    content BLOB
);
CREATE TABLE IF NOT EXISTS fs_dentry (
    parent INTEGER NOT NULL,
    name TEXT NOT NULL,
    ino INTEGER NOT NULL,
    PRIMARY KEY (parent, name)
) WITHOUT ROWID;";

// Linux errno values on every host: the overlay is the actor's own filesystem, and its errors must
// not depend on where the host runs.
pub(crate) const EPERM: i32 = 1;
pub(crate) const ENOSYS: i32 = 38;
pub(crate) const ENOENT: i32 = 2;
pub(crate) const EIO: i32 = 5;
pub(crate) const EBADF: i32 = 9;
pub(crate) const EBUSY: i32 = 16;
pub(crate) const EEXIST: i32 = 17;
pub(crate) const ENOTDIR: i32 = 20;
pub(crate) const EISDIR: i32 = 21;
pub(crate) const EINVAL: i32 = 22;
pub(crate) const ENOTEMPTY: i32 = 39;

#[derive(Debug, thiserror::Error, deno_error::JsError)]
#[class(generic)]
#[error("{message} (os error {os_errno})")]
#[property("os_errno" = self.os_errno)]
pub(crate) struct FsError {
    pub(crate) os_errno: i32,
    pub(crate) message: String,
}

pub(crate) type R<T> = Result<T, FsError>;

pub(crate) fn err<T>(errno: i32) -> R<T> {
    Err(FsError { os_errno: errno, message: strerror(errno).to_owned() })
}

fn strerror(errno: i32) -> &'static str {
    match errno {
        EPERM => "Operation not permitted",
        ENOENT => "No such file or directory",
        EIO => "Input/output error",
        EBADF => "Bad file descriptor",
        EBUSY => "Device or resource busy",
        EEXIST => "File exists",
        ENOTDIR => "Not a directory",
        EISDIR => "Is a directory",
        EINVAL => "Invalid argument",
        ENOTEMPTY => "Directory not empty",
        _ => "Unknown error",
    }
}

impl From<rusqlite::Error> for FsError {
    fn from(error: rusqlite::Error) -> Self {
        FsError { os_errno: EIO, message: format!("overlay database: {error}") }
    }
}

impl From<deno_error::JsErrorBox> for FsError {
    fn from(error: deno_error::JsErrorBox) -> Self {
        FsError { os_errno: EIO, message: error.to_string() }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Meta {
    pub(crate) ino: i64,
    pub(crate) kind: i64,
    pub(crate) mode: u32,
    pub(crate) size: u64,
    pub(crate) mtime_ms: i64,
    pub(crate) ctime_ms: i64,
    pub(crate) birthtime_ms: i64,
}

pub(crate) struct Entry {
    pub(crate) name: String,
    pub(crate) kind: i64,
}

pub(crate) struct Overlay {
    conn: Rc<Connection>,
    in_tx: bool,
    /// Set by the first mutation of the running action; Store::commit consults it.
    touched: bool,
    cwd: String,
    umask: u32,
}

const DIR_SIZE: u64 = 4096;

impl Overlay {
    pub(crate) fn new(conn: Rc<Connection>) -> Self {
        Self { conn, in_tx: false, touched: false, cwd: "/".to_owned(), umask: 0o022 }
    }

    pub(crate) fn touched(&self) -> bool {
        self.touched
    }

    /// Called by Store::commit after it finished the transaction, or after a rollback.
    pub(crate) fn reset(&mut self) {
        self.in_tx = false;
        self.touched = false;
    }

    pub(crate) fn begin_if_needed(&mut self, now: i64) -> R<()> {
        if !self.in_tx {
            self.conn.execute_batch("BEGIN IMMEDIATE")?;
            self.in_tx = true;
            self.conn.execute(
                "INSERT OR IGNORE INTO fs_node (ino, kind, mode, size, mtime_ms, ctime_ms, birthtime_ms, content)
                 VALUES (?1, ?2, ?3, 0, ?4, ?4, ?4, NULL)",
                params![ROOT, DIR, 0o755, now],
            )?;
        }
        self.touched = true;
        Ok(())
    }

    pub(crate) fn in_tx(&self) -> bool {
        self.in_tx
    }

    pub(crate) fn umask(&mut self, mask: Option<u32>) -> u32 {
        let old = self.umask;
        if let Some(mask) = mask {
            self.umask = mask & 0o777;
        }
        old
    }

    pub(crate) fn cwd(&self) -> String {
        self.cwd.clone()
    }

    pub(crate) fn chdir(&mut self, path: &str) -> R<()> {
        let parts = self.parts(path);
        let ino = self.walk(&parts)?;
        if self.meta(ino)?.kind != DIR {
            return err(ENOTDIR);
        }
        self.cwd = join(&parts);
        Ok(())
    }

    pub(crate) fn parts(&self, path: &str) -> Vec<String> {
        let full = if path.starts_with('/') { path.to_owned() } else { format!("{}/{}", self.cwd, path) };
        let mut parts: Vec<String> = Vec::new();
        for segment in full.split('/') {
            match segment {
                "" | "." => {}
                ".." => {
                    parts.pop();
                }
                other => parts.push(other.to_owned()),
            }
        }
        parts
    }

    fn child(&self, parent: i64, name: &str) -> R<Option<i64>> {
        Ok(self
            .conn
            .query_row("SELECT ino FROM fs_dentry WHERE parent = ?1 AND name = ?2", params![parent, name], |row| row.get(0))
            .optional()?)
    }

    fn walk(&self, parts: &[String]) -> R<i64> {
        let mut ino = ROOT;
        for name in parts {
            if self.meta(ino)?.kind != DIR {
                return err(ENOTDIR);
            }
            ino = match self.child(ino, name)? {
                Some(next) => next,
                None => return err(ENOENT),
            };
        }
        Ok(ino)
    }

    /// The directory that holds the last segment, and that segment.
    fn parent_and_name(&self, parts: &[String]) -> R<(i64, String)> {
        let Some((name, dirs)) = parts.split_last() else { return err(EINVAL) };
        let parent = self.walk(dirs)?;
        if self.meta(parent)?.kind != DIR {
            return err(ENOTDIR);
        }
        Ok((parent, name.clone()))
    }

    pub(crate) fn meta(&self, ino: i64) -> R<Meta> {
        let row = self
            .conn
            .query_row(
                "SELECT ino, kind, mode, size, mtime_ms, ctime_ms, birthtime_ms FROM fs_node WHERE ino = ?1",
                params![ino],
                |row| {
                    Ok(Meta {
                        ino: row.get(0)?,
                        kind: row.get(1)?,
                        mode: row.get::<_, i64>(2)? as u32,
                        size: row.get::<_, i64>(3)? as u64,
                        mtime_ms: row.get(4)?,
                        ctime_ms: row.get(5)?,
                        birthtime_ms: row.get(6)?,
                    })
                },
            )
            .optional()?;
        match row {
            Some(mut meta) => {
                if meta.kind == DIR {
                    meta.size = DIR_SIZE;
                }
                Ok(meta)
            }
            // Nothing was ever written: the root exists, empty, with no times.
            None if ino == ROOT => Ok(Meta { ino: ROOT, kind: DIR, mode: 0o755, size: DIR_SIZE, mtime_ms: 0, ctime_ms: 0, birthtime_ms: 0 }),
            None => err(ENOENT),
        }
    }

    pub(crate) fn stat(&self, path: &str) -> R<Meta> {
        let parts = self.parts(path);
        self.meta(self.walk(&parts)?)
    }

    pub(crate) fn exists(&self, path: &str) -> bool {
        self.stat(path).is_ok()
    }

    pub(crate) fn realpath(&self, path: &str) -> R<String> {
        let parts = self.parts(path);
        self.walk(&parts)?;
        Ok(join(&parts))
    }

    fn content(&self, ino: i64) -> R<Vec<u8>> {
        let blob: Option<Vec<u8>> =
            self.conn.query_row("SELECT content FROM fs_node WHERE ino = ?1", params![ino], |row| row.get(0))?;
        Ok(blob.unwrap_or_default())
    }

    fn set_content(&self, ino: i64, data: &[u8], now: i64) -> R<()> {
        self.conn.execute(
            "UPDATE fs_node SET content = ?2, size = ?3, mtime_ms = ?4, ctime_ms = ?4 WHERE ino = ?1",
            params![ino, data, data.len() as i64, now],
        )?;
        Ok(())
    }

    fn create_node(&self, kind: i64, mode: u32, now: i64, content: Option<&[u8]>) -> R<i64> {
        self.conn.execute(
            "INSERT INTO fs_node (kind, mode, size, mtime_ms, ctime_ms, birthtime_ms, content)
             VALUES (?1, ?2, ?3, ?4, ?4, ?4, ?5)",
            params![kind, mode as i64, content.map_or(0, |data| data.len() as i64), now, content],
        )?;
        Ok(self.conn.last_insert_rowid())
    }

    fn link(&self, parent: i64, name: &str, ino: i64, now: i64) -> R<()> {
        self.conn.execute("INSERT INTO fs_dentry (parent, name, ino) VALUES (?1, ?2, ?3)", params![parent, name, ino])?;
        self.touch(parent, now)
    }

    fn unlink(&self, parent: i64, name: &str, now: i64) -> R<()> {
        self.conn.execute("DELETE FROM fs_dentry WHERE parent = ?1 AND name = ?2", params![parent, name])?;
        self.touch(parent, now)
    }

    fn touch(&self, ino: i64, now: i64) -> R<()> {
        self.conn.execute("UPDATE fs_node SET mtime_ms = ?2, ctime_ms = ?2 WHERE ino = ?1", params![ino, now])?;
        Ok(())
    }

    pub(crate) fn mkdir(&mut self, path: &str, recursive: bool, mode: Option<u32>, now: i64) -> R<()> {
        self.begin_if_needed(now)?;
        let parts = self.parts(path);
        let mode = mode.unwrap_or(0o777) & !self.umask & 0o7777;
        if !recursive {
            if parts.is_empty() {
                return err(EEXIST);
            }
            let (parent, name) = self.parent_and_name(&parts)?;
            if self.child(parent, &name)?.is_some() {
                return err(EEXIST);
            }
            let ino = self.create_node(DIR, mode, now, None)?;
            return self.link(parent, &name, ino, now);
        }
        let mut current = ROOT;
        for (index, name) in parts.iter().enumerate() {
            match self.child(current, name)? {
                Some(next) => {
                    if self.meta(next)?.kind != DIR {
                        return err(if index + 1 == parts.len() { EEXIST } else { ENOTDIR });
                    }
                    current = next;
                }
                None => {
                    let ino = self.create_node(DIR, mode, now, None)?;
                    self.link(current, name, ino, now)?;
                    current = ino;
                }
            }
        }
        Ok(())
    }

    pub(crate) fn read_dir(&self, path: &str) -> R<Vec<Entry>> {
        let parts = self.parts(path);
        let ino = self.walk(&parts)?;
        if self.meta(ino)?.kind != DIR {
            return err(ENOTDIR);
        }
        let mut statement = self.conn.prepare(
            "SELECT d.name, n.kind FROM fs_dentry d JOIN fs_node n ON n.ino = d.ino WHERE d.parent = ?1 ORDER BY d.name",
        )?;
        let rows = statement.query_map(params![ino], |row| Ok(Entry { name: row.get(0)?, kind: row.get(1)? }))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub(crate) fn read_file(&self, path: &str) -> R<Vec<u8>> {
        let parts = self.parts(path);
        let ino = self.walk(&parts)?;
        if self.meta(ino)?.kind == DIR {
            return err(EISDIR);
        }
        self.content(ino)
    }

    /// Opens (and with create flags makes) a file; returns its ino.
    pub(crate) fn open_file(
        &mut self,
        path: &str,
        write: bool,
        create: bool,
        create_new: bool,
        truncate: bool,
        mode: Option<u32>,
        now: i64,
    ) -> R<i64> {
        let parts = self.parts(path);
        let existing = match self.walk(&parts) {
            Ok(ino) => Some(ino),
            Err(error) if error.os_errno == ENOENT => None,
            Err(error) => return Err(error),
        };
        match existing {
            Some(ino) => {
                if create_new {
                    return err(EEXIST);
                }
                let meta = self.meta(ino)?;
                if meta.kind == DIR && write {
                    return err(EISDIR);
                }
                if truncate && write && meta.kind == FILE {
                    self.begin_if_needed(now)?;
                    self.set_content(ino, &[], now)?;
                }
                Ok(ino)
            }
            None => {
                if !create && !create_new {
                    return err(ENOENT);
                }
                self.begin_if_needed(now)?;
                let (parent, name) = self.parent_and_name(&parts)?;
                let mode = mode.unwrap_or(0o666) & !self.umask & 0o7777;
                let ino = self.create_node(FILE, mode, now, Some(&[]))?;
                self.link(parent, &name, ino, now)?;
                Ok(ino)
            }
        }
    }

    pub(crate) fn write_file(
        &mut self,
        path: &str,
        data: &[u8],
        append: bool,
        create: bool,
        create_new: bool,
        mode: Option<u32>,
        now: i64,
    ) -> R<()> {
        let ino = self.open_file(path, true, create, create_new, false, mode, now)?;
        self.begin_if_needed(now)?;
        if append {
            let mut content = self.content(ino)?;
            content.extend_from_slice(data);
            self.set_content(ino, &content, now)
        } else {
            self.set_content(ino, data, now)
        }
    }

    pub(crate) fn file_meta(&self, ino: i64) -> R<Meta> {
        self.meta(ino)
    }

    pub(crate) fn read_at(&self, ino: i64, position: u64, length: usize) -> R<Vec<u8>> {
        let content = self.content(ino)?;
        let start = (position as usize).min(content.len());
        let end = start.saturating_add(length).min(content.len());
        Ok(content[start..end].to_vec())
    }

    /// Writes at position (or at the end when it is None) and returns the byte count.
    pub(crate) fn write_at(&mut self, ino: i64, position: Option<u64>, data: &[u8], now: i64) -> R<(usize, u64)> {
        self.begin_if_needed(now)?;
        let mut content = self.content(ino)?;
        let start = position.map_or(content.len(), |position| position as usize);
        if content.len() < start {
            content.resize(start, 0);
        }
        let end = start + data.len();
        if content.len() < end {
            content.resize(end, 0);
        }
        content[start..end].copy_from_slice(data);
        self.set_content(ino, &content, now)?;
        Ok((data.len(), end as u64))
    }

    pub(crate) fn truncate_ino(&mut self, ino: i64, len: u64, now: i64) -> R<()> {
        self.begin_if_needed(now)?;
        if self.meta(ino)?.kind == DIR {
            return err(EISDIR);
        }
        let mut content = self.content(ino)?;
        content.resize(len as usize, 0);
        self.set_content(ino, &content, now)
    }

    pub(crate) fn truncate(&mut self, path: &str, len: u64, now: i64) -> R<()> {
        let parts = self.parts(path);
        let ino = self.walk(&parts)?;
        self.truncate_ino(ino, len, now)
    }

    pub(crate) fn remove(&mut self, path: &str, recursive: bool, now: i64) -> R<()> {
        self.begin_if_needed(now)?;
        let parts = self.parts(path);
        if parts.is_empty() {
            return err(EBUSY);
        }
        let (parent, name) = self.parent_and_name(&parts)?;
        let Some(ino) = self.child(parent, &name)? else { return err(ENOENT) };
        if self.meta(ino)?.kind == DIR {
            let has_children: bool = self.conn.query_row(
                "SELECT EXISTS (SELECT 1 FROM fs_dentry WHERE parent = ?1)",
                params![ino],
                |row| row.get(0),
            )?;
            if has_children && !recursive {
                return err(ENOTEMPTY);
            }
            self.delete_tree(ino)?;
        } else {
            self.conn.execute("DELETE FROM fs_node WHERE ino = ?1", params![ino])?;
        }
        self.unlink(parent, &name, now)
    }

    fn delete_tree(&self, ino: i64) -> R<()> {
        let children: Vec<i64> = {
            let mut statement = self.conn.prepare("SELECT ino FROM fs_dentry WHERE parent = ?1")?;
            let rows = statement.query_map(params![ino], |row| row.get(0))?;
            rows.collect::<Result<_, _>>()?
        };
        for child in children {
            if self.meta(child)?.kind == DIR {
                self.delete_tree(child)?;
            } else {
                self.conn.execute("DELETE FROM fs_node WHERE ino = ?1", params![child])?;
            }
        }
        self.conn.execute("DELETE FROM fs_dentry WHERE parent = ?1", params![ino])?;
        self.conn.execute("DELETE FROM fs_node WHERE ino = ?1", params![ino])?;
        Ok(())
    }

    pub(crate) fn rmdir(&mut self, path: &str, now: i64) -> R<()> {
        let parts = self.parts(path);
        let ino = self.walk(&parts)?;
        if self.meta(ino)?.kind != DIR {
            return err(ENOTDIR);
        }
        self.remove(path, false, now)
    }

    pub(crate) fn rename(&mut self, from: &str, to: &str, now: i64) -> R<()> {
        self.begin_if_needed(now)?;
        let from_parts = self.parts(from);
        let to_parts = self.parts(to);
        if from_parts.is_empty() || to_parts.is_empty() {
            return err(EBUSY);
        }
        let (from_parent, from_name) = self.parent_and_name(&from_parts)?;
        let Some(ino) = self.child(from_parent, &from_name)? else { return err(ENOENT) };
        let (to_parent, to_name) = self.parent_and_name(&to_parts)?;
        if from_parent == to_parent && from_name == to_name {
            return Ok(());
        }
        let moving_dir = self.meta(ino)?.kind == DIR;
        if moving_dir && to_parts.len() > from_parts.len() && to_parts[..from_parts.len()] == from_parts[..] {
            return err(EINVAL);
        }
        if let Some(target) = self.child(to_parent, &to_name)? {
            let target_dir = self.meta(target)?.kind == DIR;
            match (moving_dir, target_dir) {
                (true, false) => return err(ENOTDIR),
                (false, true) => return err(EISDIR),
                (true, true) => {
                    let occupied: bool = self.conn.query_row(
                        "SELECT EXISTS (SELECT 1 FROM fs_dentry WHERE parent = ?1)",
                        params![target],
                        |row| row.get(0),
                    )?;
                    if occupied {
                        return err(ENOTEMPTY);
                    }
                    self.delete_tree(target)?;
                }
                (false, false) => {
                    self.conn.execute("DELETE FROM fs_node WHERE ino = ?1", params![target])?;
                }
            }
            self.conn.execute("DELETE FROM fs_dentry WHERE parent = ?1 AND name = ?2", params![to_parent, to_name])?;
        }
        self.conn.execute("DELETE FROM fs_dentry WHERE parent = ?1 AND name = ?2", params![from_parent, from_name])?;
        self.conn.execute(
            "INSERT INTO fs_dentry (parent, name, ino) VALUES (?1, ?2, ?3)",
            params![to_parent, to_name, ino],
        )?;
        self.touch(from_parent, now)?;
        self.touch(to_parent, now)?;
        self.conn.execute("UPDATE fs_node SET ctime_ms = ?2 WHERE ino = ?1", params![ino, now])?;
        Ok(())
    }

    pub(crate) fn copy_file(&mut self, from: &str, to: &str, now: i64) -> R<()> {
        let data = self.read_file(from)?;
        self.write_file(to, &data, false, true, false, None, now)
    }

    pub(crate) fn chmod(&mut self, path: &str, mode: u32, now: i64) -> R<()> {
        self.begin_if_needed(now)?;
        let parts = self.parts(path);
        let ino = self.walk(&parts)?;
        self.chmod_ino(ino, mode, now)
    }

    pub(crate) fn chmod_ino(&mut self, ino: i64, mode: u32, now: i64) -> R<()> {
        self.begin_if_needed(now)?;
        self.conn.execute(
            "UPDATE fs_node SET mode = ?2, ctime_ms = ?3 WHERE ino = ?1",
            params![ino, (mode & 0o7777) as i64, now],
        )?;
        Ok(())
    }

    pub(crate) fn utime(&mut self, path: &str, mtime_ms: i64, now: i64) -> R<()> {
        let parts = self.parts(path);
        let ino = self.walk(&parts)?;
        self.utime_ino(ino, mtime_ms, now)
    }

    pub(crate) fn utime_ino(&mut self, ino: i64, mtime_ms: i64, now: i64) -> R<()> {
        self.begin_if_needed(now)?;
        self.conn.execute(
            "UPDATE fs_node SET mtime_ms = ?2, ctime_ms = ?3 WHERE ino = ?1",
            params![ino, mtime_ms, now],
        )?;
        Ok(())
    }

    /// Creates a unique directory or empty file: prefix + 6 characters from `name`.
    pub(crate) fn make_temp(&mut self, prefix: &str, suffix: &str, dir: bool, now: i64, mut name: impl FnMut() -> String) -> R<String> {
        for _ in 0..100 {
            let path = format!("{prefix}{}{suffix}", name());
            if self.exists(&path) {
                continue;
            }
            if dir {
                self.mkdir(&path, false, Some(0o700), now)?;
            } else {
                self.open_file(&path, true, true, true, false, Some(0o600), now)?;
            }
            return Ok(path);
        }
        err(EEXIST)
    }

    pub(crate) fn ensure_dir(&mut self, path: &str, now: i64) -> R<()> {
        self.mkdir(path, true, Some(0o777), now)
    }
}

fn join(parts: &[String]) -> String {
    format!("/{}", parts.join("/"))
}

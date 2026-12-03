use crate::AnyError;
use crate::node::overlay::{Overlay, SCHEMA};
use rusqlite::{Connection, OptionalExtension, params};
use std::cell::RefCell;
use std::rc::Rc;
use std::fs;
use std::path::Path;

/// Serializer of the stored snapshot bytes; a later slice migrates on this value.
pub(crate) const FORMAT_V8_VS: &str = "v8-vs";

pub(crate) struct Stored {
    pub(crate) version: u64,
    pub(crate) snapshot: Vec<u8>,
    /// The invocation whose commit wrote this row; startup uses it to close the crash gap
    /// between this commit and the intent.db status update.
    pub(crate) last_invocation_id: Option<String>,
}

/// One SQLite file per actor. The actor's file overlay lives in the same file, so @state and
/// files commit in one transaction.
#[derive(Clone)]
pub(crate) struct Store {
    connection: Rc<Connection>,
}

impl Store {
    pub(crate) fn open(path: &Path) -> Result<Self, AnyError> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let connection = Rc::new(Connection::open(path)?);
        // Rollback journal plus FULL sync keeps the actor in one file and fsyncs every commit.
        connection.execute_batch(
            "PRAGMA synchronous = FULL;
             CREATE TABLE IF NOT EXISTS state (
                 id INTEGER PRIMARY KEY CHECK (id = 0),
                 version INTEGER NOT NULL,
                 format TEXT NOT NULL,
                 snapshot BLOB NOT NULL
             );",
        )?;
        connection.execute_batch(SCHEMA)?;
        let has_column = connection
            .prepare("PRAGMA table_info(state)")?
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<Result<Vec<_>, _>>()?
            .iter()
            .any(|name| name == "last_invocation_id");
        if !has_column {
            connection.execute_batch("ALTER TABLE state ADD COLUMN last_invocation_id TEXT")?;
        }
        Ok(Self { connection })
    }

    pub(crate) fn connection(&self) -> Rc<Connection> {
        self.connection.clone()
    }

    pub(crate) fn load(&self) -> Result<Option<Stored>, AnyError> {
        let row = self
            .connection
            .query_row("SELECT version, format, snapshot, last_invocation_id FROM state WHERE id = 0", [], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Vec<u8>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            })
            .optional()?;
        match row {
            None => Ok(None),
            Some((version, format, snapshot, last_invocation_id)) if format == FORMAT_V8_VS => {
                Ok(Some(Stored { version: version as u64, snapshot, last_invocation_id }))
            }
            Some((_, format, _, _)) => Err(format!("unsupported snapshot format {format}").into()),
        }
    }

    /// Commits @state in the transaction the overlay already opened for the action's file writes
    /// (or in a fresh one): files and state become durable together, with one fsync.
    pub(crate) fn commit(
        &mut self,
        overlay: &Rc<RefCell<Overlay>>,
        version: u64,
        snapshot: &[u8],
        invocation_id: &str,
    ) -> Result<(), AnyError> {
        if !overlay.borrow().in_tx() {
            self.connection.execute_batch("BEGIN IMMEDIATE")?;
        }
        let written = self.connection.execute(
            "INSERT INTO state (id, version, format, snapshot, last_invocation_id) VALUES (0, ?1, ?2, ?3, ?4)
             ON CONFLICT (id) DO UPDATE SET version = ?1, format = ?2, snapshot = ?3, last_invocation_id = ?4",
            params![version as i64, FORMAT_V8_VS, snapshot, invocation_id],
        );
        let result = written.and_then(|_| self.connection.execute_batch("COMMIT"));
        if let Err(error) = result {
            self.rollback(overlay);
            return Err(error.into());
        }
        overlay.borrow_mut().reset();
        Ok(())
    }

    /// Discards the action's file writes. Called before the isolate is dropped on every failure
    /// path, so no hot journal outlives the action.
    pub(crate) fn rollback(&mut self, overlay: &Rc<RefCell<Overlay>>) {
        if !self.connection.is_autocommit() {
            if let Err(error) = self.connection.execute_batch("ROLLBACK") {
                eprintln!("store rollback failed: {error}");
            }
        }
        overlay.borrow_mut().reset();
    }
}

/// Percent-encodes everything outside [A-Za-z0-9_-] so a URL segment cannot escape the data dir.
pub(crate) fn file_safe(segment: &str) -> String {
    let mut out = String::new();
    for byte in segment.bytes() {
        if byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-' {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

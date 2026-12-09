use crate::AnyError;
use crate::journal::Entry;
use rusqlite::{Connection, ErrorCode, OptionalExtension, Row, params};
use serde_json::{Value, json};
use std::cell::Cell;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

/// Commits that were made with synchronous=FULL (one WAL fsync each); GET /_debug/stats.
pub(crate) static DURABLE_COMMITS: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug)]
pub(crate) struct Invocation {
    pub(crate) id: String,
    pub(crate) app: String,
    pub(crate) actor_type: String,
    pub(crate) actor_id: String,
    pub(crate) action: String,
    pub(crate) args: String,
    pub(crate) digest: String,
    pub(crate) runtime_version: String,
    pub(crate) seed: Option<Vec<u8>>,
    pub(crate) status: String,
    pub(crate) failure_reason: Option<String>,
    pub(crate) recovery_count: i64,
    pub(crate) idempotency_key: Option<String>,
    pub(crate) response_status: Option<u16>,
    pub(crate) response_body: Option<String>,
    pub(crate) created_ms: i64,
    pub(crate) finished_ms: Option<i64>,
}

impl Invocation {
    pub(crate) fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "app": self.app,
            "actorType": self.actor_type,
            "actorId": self.actor_id,
            "action": self.action,
            "args": serde_json::from_str::<Value>(&self.args).unwrap_or(Value::Null),
            "digest": self.digest,
            "runtimeVersion": self.runtime_version,
            "hasSeed": self.seed.is_some(),
            "status": self.status,
            "failureReason": self.failure_reason,
            "recoveryCount": self.recovery_count,
            "idempotencyKey": self.idempotency_key,
            "response": self.response_status.map(|status| json!({
                "status": status,
                "body": self.response_body.as_deref().and_then(|body| serde_json::from_str::<Value>(body).ok()),
            })),
            "createdMs": self.created_ms,
            "finishedMs": self.finished_ms,
        })
    }
}

pub(crate) enum Created {
    New,
    /// The request's Idempotency-Key already belongs to this invocation.
    Existing(Box<Invocation>),
}

/// One connection of the runtime-wide intent.db. Every actor thread opens its own: WAL lets them
/// write one file concurrently.
pub(crate) struct IntentDb {
    connection: Connection,
    full: Cell<bool>,
}

const COLUMNS: &str = "id, app, actor_type, actor_id, action, args, digest, runtime_version, seed, status, failure_reason, recovery_count, idempotency_key, response_status, response_body, created_ms, finished_ms";

fn invocation_from(row: &Row) -> rusqlite::Result<Invocation> {
    Ok(Invocation {
        id: row.get(0)?,
        app: row.get(1)?,
        actor_type: row.get(2)?,
        actor_id: row.get(3)?,
        action: row.get(4)?,
        args: row.get(5)?,
        digest: row.get(6)?,
        runtime_version: row.get(7)?,
        seed: row.get(8)?,
        status: row.get(9)?,
        failure_reason: row.get(10)?,
        recovery_count: row.get(11)?,
        idempotency_key: row.get(12)?,
        response_status: row.get::<_, Option<i64>>(13)?.map(|status| status as u16),
        response_body: row.get(14)?,
        created_ms: row.get(15)?,
        finished_ms: row.get(16)?,
    })
}

impl IntentDb {
    pub(crate) fn open(path: &Path) -> Result<Self, AnyError> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let connection = Connection::open(path)?;
        connection.busy_timeout(std::time::Duration::from_secs(10))?;
        connection.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE IF NOT EXISTS invocations (
                 id TEXT PRIMARY KEY,
                 app TEXT NOT NULL,
                 actor_type TEXT NOT NULL,
                 actor_id TEXT NOT NULL,
                 action TEXT NOT NULL,
                 args TEXT NOT NULL,
                 digest TEXT NOT NULL,
                 runtime_version TEXT NOT NULL,
                 seed BLOB,
                 status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
                 failure_reason TEXT,
                 recovery_count INTEGER NOT NULL DEFAULT 0,
                 idempotency_key TEXT,
                 response_status INTEGER,
                 response_body TEXT,
                 created_ms INTEGER NOT NULL,
                 finished_ms INTEGER
             );
             CREATE UNIQUE INDEX IF NOT EXISTS invocations_idempotency_key
                 ON invocations (idempotency_key) WHERE idempotency_key IS NOT NULL;
             CREATE TABLE IF NOT EXISTS journal (
                 invocation_id TEXT NOT NULL,
                 seq INTEGER NOT NULL,
                 op TEXT NOT NULL,
                 args_hash TEXT NOT NULL,
                 result_json TEXT,
                 result_blob BLOB,
                 PRIMARY KEY (invocation_id, seq)
             );",
        )?;
        Ok(Self { connection, full: Cell::new(false) })
    }

    /// WAL + NORMAL commits without an fsync and survive a process kill; a later FULL commit
    /// fsyncs everything written before it.
    fn sync(&self, full: bool) -> Result<(), AnyError> {
        if self.full.get() != full {
            self.connection
                .execute_batch(if full { "PRAGMA synchronous = FULL" } else { "PRAGMA synchronous = NORMAL" })?;
            self.full.set(full);
        }
        if full {
            DURABLE_COMMITS.fetch_add(1, Ordering::Relaxed);
        }
        Ok(())
    }

    /// Inserts a pending invocation without an fsync: nothing outside the process has observed it yet.
    pub(crate) fn create(&self, invocation: &Invocation) -> Result<Created, AnyError> {
        self.sync(false)?;
        let inserted = self.connection.execute(
            &format!("INSERT INTO invocations ({COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'pending', NULL, 0, ?10, NULL, NULL, ?11, NULL)"),
            params![
                invocation.id,
                invocation.app,
                invocation.actor_type,
                invocation.actor_id,
                invocation.action,
                invocation.args,
                invocation.digest,
                invocation.runtime_version,
                invocation.seed,
                invocation.idempotency_key,
                invocation.created_ms,
            ],
        );
        match inserted {
            Ok(_) => Ok(Created::New),
            Err(rusqlite::Error::SqliteFailure(error, _))
                if error.code == ErrorCode::ConstraintViolation =>
            {
                let key = invocation.idempotency_key.as_deref().unwrap_or_default();
                match self.by_idempotency_key(key)? {
                    Some(existing) => Ok(Created::Existing(Box::new(existing))),
                    None => Err("invocation insert violated a constraint".into()),
                }
            }
            Err(error) => Err(error.into()),
        }
    }

    pub(crate) fn get(&self, id: &str) -> Result<Option<Invocation>, AnyError> {
        Ok(self
            .connection
            .query_row(&format!("SELECT {COLUMNS} FROM invocations WHERE id = ?1"), [id], invocation_from)
            .optional()?)
    }

    pub(crate) fn by_idempotency_key(&self, key: &str) -> Result<Option<Invocation>, AnyError> {
        Ok(self
            .connection
            .query_row(
                &format!("SELECT {COLUMNS} FROM invocations WHERE idempotency_key = ?1"),
                [key],
                invocation_from,
            )
            .optional()?)
    }

    pub(crate) fn pending(&self) -> Result<Vec<Invocation>, AnyError> {
        let mut statement = self.connection.prepare(&format!(
            "SELECT {COLUMNS} FROM invocations WHERE status = 'pending' ORDER BY created_ms, id"
        ))?;
        let rows = statement.query_map([], invocation_from)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub(crate) fn load_journal(&self, id: &str) -> Result<Vec<Entry>, AnyError> {
        let mut statement = self.connection.prepare(
            "SELECT seq, op, args_hash, result_json, result_blob FROM journal WHERE invocation_id = ?1 ORDER BY seq",
        )?;
        let rows = statement.query_map([id], |row| {
            Ok(Entry {
                seq: row.get::<_, i64>(0)? as u64,
                op: row.get(1)?,
                args_hash: row.get(2)?,
                result: row.get(3)?,
                blob: row.get::<_, Option<Vec<u8>>>(4)?.unwrap_or_default(),
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Writes journal entries (and optionally the response to hand out) in one transaction.
    /// `durable` makes it an fsync'd commit; entries that were buffered before it ride along.
    pub(crate) fn append(
        &self,
        id: &str,
        entries: &[Entry],
        response: Option<(u16, &str)>,
        durable: bool,
    ) -> Result<(), AnyError> {
        self.sync(durable)?;
        let transaction = self.connection.unchecked_transaction()?;
        for entry in entries {
            transaction.execute(
                "INSERT OR REPLACE INTO journal (invocation_id, seq, op, args_hash, result_json, result_blob) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![id, entry.seq as i64, entry.op, entry.args_hash, entry.result, entry.blob],
            )?;
        }
        if let Some((status, body)) = response {
            transaction.execute(
                "UPDATE invocations SET response_status = ?2, response_body = ?3 WHERE id = ?1",
                params![id, status as i64, body],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    /// Terminal state: deletes the seed so the invocation cannot be resumed, rewound or forked.
    /// No fsync; startup reconciliation recovers a lost update from the actor's last_invocation_id.
    pub(crate) fn finish(
        &self,
        id: &str,
        status: &str,
        failure_reason: Option<&str>,
        response: Option<(u16, &str)>,
    ) -> Result<(), AnyError> {
        self.sync(false)?;
        let transaction = self.connection.unchecked_transaction()?;
        transaction.execute(
            "UPDATE invocations SET status = ?2, failure_reason = ?3, seed = NULL, finished_ms = ?4 WHERE id = ?1",
            params![id, status, failure_reason, now_ms()],
        )?;
        if let Some((code, body)) = response {
            transaction.execute(
                "UPDATE invocations SET response_status = ?2, response_body = ?3 WHERE id = ?1",
                params![id, code as i64, body],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub(crate) fn set_recovery_count(&self, id: &str, count: i64) -> Result<(), AnyError> {
        self.sync(true)?;
        self.connection
            .execute("UPDATE invocations SET recovery_count = ?2 WHERE id = ?1", params![id, count])?;
        Ok(())
    }
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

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
    /// Folds the write-ahead log into intent.db so the file alone carries the whole state.
    pub(crate) fn checkpoint(&self) -> Result<(), AnyError> {
        self.connection.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
        Ok(())
    }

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
             CREATE TABLE IF NOT EXISTS names (
                 type TEXT NOT NULL, key TEXT NOT NULL, id TEXT NOT NULL,
                 PRIMARY KEY(type, key)
             );
             CREATE TABLE IF NOT EXISTS detached (
                 seq INTEGER NOT NULL, type TEXT NOT NULL, id TEXT NOT NULL,
                 action TEXT NOT NULL, args BLOB NOT NULL, due_ms REAL NOT NULL, after_ms REAL,
                 sender_invocation TEXT NOT NULL, state TEXT NOT NULL, app TEXT NOT NULL,
                 PRIMARY KEY(sender_invocation, seq)
             );
             CREATE TABLE IF NOT EXISTS actor_records (
                 app TEXT NOT NULL, type TEXT NOT NULL, id TEXT NOT NULL,
                 input BLOB NOT NULL, sender_invocation TEXT, alive INTEGER NOT NULL,
                 PRIMARY KEY(app, type, id)
             );
             CREATE TABLE IF NOT EXISTS actor_chains (
                 invocation_id TEXT PRIMARY KEY, chain TEXT NOT NULL
             );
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
        if status == "completed" {
            transaction.execute("UPDATE detached SET state = ?2, due_ms = CASE WHEN after_ms IS NULL THEN due_ms ELSE ?4 + after_ms END WHERE sender_invocation = ?1 AND state = ?3", params![id, "ready", "staged", now_ms()])?;
        } else {
            transaction.execute("DELETE FROM detached WHERE sender_invocation = ?1 AND state = ?2", params![id, "staged"])?;
            transaction.execute("UPDATE actor_records SET alive = ?2 WHERE sender_invocation = ?1", params![id, 0])?;
        }
        transaction.commit()?;
        Ok(())
    }

    /// Ends a days-style root transaction (a worker request). A root has no invocations row: success
    /// releases its staged detached sends, failure drops them and discards its keyless spawns.
    pub(crate) fn finish_root(&self, root: &str, ok: bool) -> Result<(), AnyError> {
        let transaction = self.connection.unchecked_transaction()?;
        if ok {
            transaction.execute("UPDATE detached SET state = ?2, due_ms = CASE WHEN after_ms IS NULL THEN due_ms ELSE ?4 + after_ms END WHERE sender_invocation = ?1 AND state = ?3", params![root, "ready", "staged", now_ms()])?;
        } else {
            transaction.execute("DELETE FROM detached WHERE sender_invocation = ?1 AND state = ?2", params![root, "staged"])?;
            transaction.execute("UPDATE actor_records SET alive = ?2 WHERE sender_invocation = ?1", params![root, 0])?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub(crate) fn bind_name(&self, actor_type: &str, key: &str, id: &str) -> Result<(), AnyError> {
        self.connection.execute("INSERT INTO names(type,key,id) VALUES (?1,?2,?3) ON CONFLICT(type,key) DO UPDATE SET id = ?3", params![actor_type,key,id])?;
        Ok(())
    }

    pub(crate) fn resolve_name(
        &self,
        actor_type: &str,
        key: &str,
    ) -> Result<Option<String>, AnyError> {
        Ok(self
            .connection
            .query_row(
                "SELECT id FROM names WHERE type = ?1 AND key = ?2",
                params![actor_type, key],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub(crate) fn register_actor(
        &self,
        app: &str,
        actor_type: &str,
        id: &str,
        input: &[u8],
        sender: Option<&str>,
    ) -> Result<(), AnyError> {
        self.connection.execute("INSERT OR IGNORE INTO actor_records(app,type,id,input,sender_invocation,alive) VALUES (?1,?2,?3,?4,?5,?6)", params![app,actor_type,id,input,sender,1])?;
        Ok(())
    }

    pub(crate) fn actor_input(
        &self,
        app: &str,
        actor_type: &str,
        id: &str,
    ) -> Result<Option<(Vec<u8>, bool)>, AnyError> {
        Ok(self
            .connection
            .query_row(
                "SELECT input,alive FROM actor_records WHERE app = ?1 AND type = ?2 AND id = ?3",
                params![app, actor_type, id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?)
    }

    pub(crate) fn chain(&self, id: &str) -> Result<Vec<(String, String)>, AnyError> {
        let text: Option<String> = self
            .connection
            .query_row(
                "SELECT chain FROM actor_chains WHERE invocation_id = ?1",
                [id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(match text {
            Some(text) => serde_json::from_str(&text)?,
            None => Vec::new(),
        })
    }

    pub(crate) fn set_chain(&self, id: &str, chain: &[(String, String)]) -> Result<(), AnyError> {
        self.connection.execute(
            "INSERT OR IGNORE INTO actor_chains(invocation_id,chain) VALUES (?1,?2)",
            params![id, serde_json::to_string(chain)?],
        )?;
        Ok(())
    }

    pub(crate) fn stage_detached(
        &self,
        sender: &str,
        seq: u64,
        actor_type: &str,
        id: &str,
        action: &str,
        args: &[u8],
        due: f64,
        after_ms: Option<f64>,
        app: &str,
    ) -> Result<(), AnyError> {
        self.connection.execute("INSERT OR IGNORE INTO detached(seq,type,id,action,args,due_ms,sender_invocation,state,after_ms,app) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)", params![seq as i64,actor_type,id,action,args,due,sender,"staged",after_ms,app])?;
        Ok(())
    }

    pub(crate) fn ready_detached(&self) -> Result<Vec<Detached>, AnyError> {
        let mut statement = self.connection.prepare("SELECT d.seq,d.type,d.id,d.action,d.args,d.due_ms,d.sender_invocation,d.app FROM detached d WHERE d.state = ?1 AND NOT EXISTS (SELECT 1 FROM detached earlier WHERE earlier.app = d.app AND earlier.type = d.type AND earlier.id = d.id AND earlier.state = ?1 AND (earlier.due_ms < d.due_ms OR (earlier.due_ms = d.due_ms AND earlier.rowid < d.rowid))) ORDER BY d.due_ms, d.rowid")?;
        let rows = statement.query_map(["ready"], |row| {
            Ok(Detached {
                seq: row.get::<_, i64>(0)? as u64,
                actor_type: row.get(1)?,
                id: row.get(2)?,
                action: row.get(3)?,
                args: row.get(4)?,
                due: row.get(5)?,
                sender: row.get(6)?,
                app: row.get(7)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub(crate) fn finish_detached(&self, sender: &str, seq: u64) -> Result<(), AnyError> {
        self.connection.execute(
            "UPDATE detached SET state = ?3 WHERE sender_invocation = ?1 AND seq = ?2",
            params![sender, seq as i64, "done"],
        )?;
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

pub(crate) struct Detached {
    pub(crate) seq: u64,
    pub(crate) actor_type: String,
    pub(crate) id: String,
    pub(crate) action: String,
    pub(crate) args: Vec<u8>,
    pub(crate) due: f64,
    pub(crate) sender: String,
    pub(crate) app: String,
}

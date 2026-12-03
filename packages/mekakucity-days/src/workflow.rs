//! Cloudflare Workflows for the Worker host: durable instances of the bundle's WorkflowEntrypoint classes.
//!
//! The engine is JavaScript (src/node/js/worker_workflow.js) and runs in the app's Worker isolate; this file is the
//! durable store behind it, one SQLite file per app: <data-dir>/workflows/<appId>.sqlite3 (WAL, synchronous=FULL, so a
//! row that an op returned from survives kill -9 and power loss).
//!
//! Tables
//!   instances(binding, id, params, status, output, error, created_at, updated_at)   PK (binding, id)
//!     status: 'running' | 'complete' | 'errored'. created by createBatch/create with INSERT OR IGNORE, so an id that
//!     exists in any status is skipped (Cloudflare's createBatch semantics: an existing id is never re-created).
//!   steps(binding, id, name, kind, result, wake_at, done_at)                         PK (binding, id, name)
//!     kind 'do'   : result = tagged JSON of the callback's return value (Date, BigInt, Map, Set, bytes survive; NULL for undefined); row written only after the
//!                   callback succeeded, so a row means "completed".
//!     kind 'sleep': wake_at = epoch ms fixed the first time the sleep is reached; done_at set when it fired.
//!
//! Resume algorithm (on every start, and the same code path as a fresh instance)
//!   1. SELECT instances WHERE status = 'running' and run each: new Entrypoint(ctx, env).run(event, step) from the top.
//!   2. step.do(name): a steps row exists -> return its result without calling the callback; otherwise call it, retry
//!      a throwing callback with bounded exponential backoff (default 5 retries, base 1s, cap 30s) unless the error's
//!      name is NonRetryableError, then INSERT the row before returning. A crash mid-callback re-runs it (at least once).
//!   3. step.sleep(name): no row -> INSERT wake_at = now + ms; then wait until wake_at (0 if already past, so a
//!      restart after the deadline does not sleep again), then mark done_at.
//!   4. run() returning -> status 'complete'; a terminal failure (NonRetryableError, retries exhausted, run() throwing)
//!      -> status 'errored' with the message; neither is resumed again.
//!   Step names repeated within one run() get a "-N" suffix by occurrence, as Cloudflare does.
use crate::AnyError;
use deno_core::{OpState, extension, op2};
use deno_error::JsErrorBox;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use std::path::Path;

#[derive(Clone)]
pub(crate) struct WorkflowStore {
    conn: std::rc::Rc<Connection>,
    bindings: Vec<(String, String)>,
}

/// Opens the app's store when its wrangler config declares workflows; None otherwise.
pub(crate) fn open(data_dir: &Path, app_id: &str, bundle: &Path) -> Result<Option<WorkflowStore>, AnyError> {
    let wrangler = ["wrangler.jsonc", "wrangler.json"].iter().map(|name| bundle.join(name)).find(|path| path.is_file());
    let Some(path) = wrangler else { return Ok(None) };
    let json: serde_json::Value = serde_json::from_str(&crate::worker::strip_jsonc(&std::fs::read_to_string(&path)?))
        .map_err(|error| format!("{}: {error}", path.display()))?;
    let mut bindings = Vec::new();
    for entry in json.get("workflows").and_then(|v| v.as_array()).into_iter().flatten() {
        if let (Some(binding), Some(class)) =
            (entry.get("binding").and_then(|v| v.as_str()), entry.get("class_name").and_then(|v| v.as_str()))
        {
            bindings.push((binding.to_owned(), class.to_owned()));
        }
    }
    if bindings.is_empty() {
        return Ok(None);
    }
    let dir = data_dir.join("workflows");
    std::fs::create_dir_all(&dir)?;
    let conn = Connection::open(dir.join(format!("{app_id}.sqlite3")))?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "FULL")?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS instances(
           binding TEXT NOT NULL, id TEXT NOT NULL, params TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running',
           output TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
           PRIMARY KEY (binding, id));
         CREATE TABLE IF NOT EXISTS steps(
           binding TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
           result TEXT, wake_at INTEGER, done_at INTEGER,
           PRIMARY KEY (binding, id, name));",
    )?;
    Ok(Some(WorkflowStore { conn: std::rc::Rc::new(conn), bindings }))
}

/// Number of workflow instances running in this heap; the host keeps the heap alive past its cap while it is above zero.
#[derive(Clone, Default)]
pub(crate) struct WfActive(pub std::rc::Rc<std::cell::Cell<i64>>);

pub(crate) fn install(state: &mut OpState, store: Option<WorkflowStore>) {
    state.put(WfActive::default());
    if let Some(store) = store {
        state.put(store);
    }
}

fn store(state: &mut OpState) -> Result<&mut WorkflowStore, JsErrorBox> {
    state.try_borrow_mut::<WorkflowStore>().ok_or_else(|| JsErrorBox::generic("no workflows are configured"))
}

fn sql(error: rusqlite::Error) -> JsErrorBox {
    JsErrorBox::generic(format!("workflow store: {error}"))
}

#[op2]
#[serde]
fn op_k_wf_bindings(state: &mut OpState) -> Vec<(String, String)> {
    state.try_borrow::<WorkflowStore>().map(|s| s.bindings.clone()).unwrap_or_default()
}

#[op2(fast)]
fn op_k_wf_create(
    state: &mut OpState,
    #[string] binding: String,
    #[string] id: String,
    #[string] params: String,
    now: f64,
) -> Result<bool, JsErrorBox> {
    let changed = store(state)?
        .conn
        .execute(
            "INSERT OR IGNORE INTO instances(binding, id, params, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
            params![binding, id, params, now as i64],
        )
        .map_err(sql)?;
    Ok(changed == 1)
}

#[derive(Serialize)]
struct Pending {
    binding: String,
    id: String,
    params: String,
    created_at: f64,
}

#[op2]
#[serde]
fn op_k_wf_pending(state: &mut OpState) -> Result<Vec<Pending>, JsErrorBox> {
    let conn = &store(state)?.conn;
    let mut statement = conn
        .prepare("SELECT binding, id, params, created_at FROM instances WHERE status = 'running' ORDER BY created_at, id")
        .map_err(sql)?;
    let rows = statement
        .query_map([], |row| {
            Ok(Pending { binding: row.get(0)?, id: row.get(1)?, params: row.get(2)?, created_at: row.get::<_, i64>(3)? as f64 })
        })
        .map_err(sql)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(sql)
}

#[derive(Serialize)]
struct InstanceOut {
    status: String,
    output: Option<String>,
    error: Option<String>,
    params: String,
}

#[op2]
#[serde]
fn op_k_wf_instance(state: &mut OpState, #[string] binding: String, #[string] id: String) -> Result<Option<InstanceOut>, JsErrorBox> {
    store(state)?
        .conn
        .query_row(
            "SELECT status, output, error, params FROM instances WHERE binding = ?1 AND id = ?2",
            params![binding, id],
            |row| Ok(InstanceOut { status: row.get(0)?, output: row.get(1)?, error: row.get(2)?, params: row.get(3)? }),
        )
        .optional()
        .map_err(sql)
}

#[derive(Serialize)]
struct StepOut {
    kind: String,
    result: Option<String>,
    wake_at: Option<f64>,
    done: bool,
}

#[op2]
#[serde]
fn op_k_wf_step_get(
    state: &mut OpState,
    #[string] binding: String,
    #[string] id: String,
    #[string] name: String,
) -> Result<Option<StepOut>, JsErrorBox> {
    store(state)?
        .conn
        .query_row(
            "SELECT kind, result, wake_at, done_at FROM steps WHERE binding = ?1 AND id = ?2 AND name = ?3",
            params![binding, id, name],
            |row| {
                Ok(StepOut {
                    kind: row.get(0)?,
                    result: row.get(1)?,
                    wake_at: row.get::<_, Option<i64>>(2)?.map(|v| v as f64),
                    done: row.get::<_, Option<i64>>(3)?.is_some(),
                })
            },
        )
        .optional()
        .map_err(sql)
}

/// kind 'do': stores the result (done at once). kind 'sleep': stores wake_at, not done.
#[op2]
fn op_k_wf_step_put(
    state: &mut OpState,
    #[string] binding: String,
    #[string] id: String,
    #[string] name: String,
    #[string] kind: String,
    #[string] result: Option<String>,
    wake_at: Option<f64>,
    now: f64,
) -> Result<(), JsErrorBox> {
    let done = if kind == "do" { Some(now as i64) } else { None };
    store(state)?
        .conn
        .execute(
            "INSERT OR REPLACE INTO steps(binding, id, name, kind, result, wake_at, done_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![binding, id, name, kind, result, wake_at.map(|v| v as i64), done],
        )
        .map_err(sql)?;
    Ok(())
}

#[op2(fast)]
fn op_k_wf_step_done(state: &mut OpState, #[string] binding: String, #[string] id: String, #[string] name: String, now: f64) -> Result<(), JsErrorBox> {
    store(state)?
        .conn
        .execute(
            "UPDATE steps SET done_at = ?4 WHERE binding = ?1 AND id = ?2 AND name = ?3",
            params![binding, id, name, now as i64],
        )
        .map_err(sql)?;
    Ok(())
}

#[op2]
fn op_k_wf_finish(
    state: &mut OpState,
    #[string] binding: String,
    #[string] id: String,
    #[string] status: String,
    #[string] output: Option<String>,
    #[string] error: Option<String>,
    now: f64,
) -> Result<(), JsErrorBox> {
    store(state)?
        .conn
        .execute(
            "UPDATE instances SET status = ?3, output = ?4, error = ?5, updated_at = ?6 WHERE binding = ?1 AND id = ?2",
            params![binding, id, status, output, error, now as i64],
        )
        .map_err(sql)?;
    Ok(())
}

#[op2(fast)]
fn op_k_wf_active(state: &mut OpState, delta: i32) {
    if let Some(active) = state.try_borrow::<WfActive>() {
        active.0.set(active.0.get() + delta as i64);
    }
}

#[op2]
#[string]
fn op_k_wf_retry_base() -> String {
    std::env::var("KATSUDOU_WORKFLOW_RETRY_MS").unwrap_or_default()
}

extension!(
    katsudou_workflow,
    ops = [
        op_k_wf_bindings, op_k_wf_create, op_k_wf_pending, op_k_wf_instance, op_k_wf_step_get, op_k_wf_step_put,
        op_k_wf_step_done, op_k_wf_finish, op_k_wf_retry_base, op_k_wf_active
    ]
);

pub(crate) fn extension() -> deno_core::Extension {
    katsudou_workflow::init()
}

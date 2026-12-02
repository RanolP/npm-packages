//! Worker stateful actors: one queue and lazily loaded isolate per actor. Calls enter the isolate in FIFO order
//! and interleave at I/O awaits (celld semantics); storage commits at the turn boundary and before any egress.
use crate::AnyError;
use crate::node::ported::worker::WorkerConfig;
use deno_core::{JsRuntime, OpState, PollEventLoopOptions, extension, op2};
use deno_error::JsErrorBox;
use rusqlite::{Connection, OptionalExtension, params};
use sha2::Digest;
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::task::Poll;
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, oneshot};

struct Call {
    method: String,
    args: String,
    /// Stateful Actor: an `__alarm` wake names the alarm generation it was queued for; a wake whose generation is no
    /// longer the pending one is discarded at dequeue.
    expect: Option<i64>,
    reply: oneshot::Sender<Result<String, String>>,
}

pub(crate) struct Manager {
    bindings: Vec<(String, String)>,
    dir: PathBuf,
    main: PathBuf,
    data: PathBuf,
    vars: HashMap<String, String>,
    assets: Option<PathBuf>,
    idle: Duration,
    objects: Mutex<HashMap<(String, String), mpsc::UnboundedSender<Call>>>,
    /// Shared alarm scheduler: due time (ms since epoch) per stateful actor, so an idle actor can retire and still be woken.
    alarms: Mutex<HashMap<(String, String), AlarmWake>>,
    alarms_wake: Condvar,
}

impl Manager {
    pub(crate) fn open(
        app: &str,
        dir: &Path,
        main: &Path,
        data: &Path,
        config: &WorkerConfig,
        idle: Duration,
    ) -> Result<Arc<Self>, AnyError> {
        let path = ["wrangler.jsonc", "wrangler.json"]
            .iter()
            .map(|name| dir.join(name))
            .find(|p| p.is_file());
        let json: serde_json::Value = match path {
            Some(path) => {
                serde_json::from_str(&crate::worker::strip_jsonc(&std::fs::read_to_string(path)?))?
            }
            None => serde_json::Value::Null,
        };
        let mut bindings = Vec::new();
        for binding in json
            .pointer("/durable_objects/bindings")
            .and_then(|v| v.as_array())
            .into_iter()
            .flatten()
        {
            let name = binding
                .get("name")
                .and_then(|v| v.as_str())
                .ok_or("DO binding needs name")?;
            let class = binding
                .get("class_name")
                .and_then(|v| v.as_str())
                .ok_or("DO binding needs class_name")?;
            bindings.push((name.to_owned(), class.to_owned()));
        }
        let manager = Arc::new(Self {
            bindings,
            dir: dir.to_owned(),
            main: main.to_owned(),
            data: data.join("do").join(hex_name(app)),
            vars: config.vars.clone(),
            assets: config.assets_dir.clone(),
            idle,
            objects: Mutex::new(HashMap::new()),
            alarms: Mutex::new(HashMap::new()),
            alarms_wake: Condvar::new(),
        });
        let weak = Arc::downgrade(&manager);
        std::thread::Builder::new()
            .name("katsudou-alarms".into())
            .spawn(move || alarm_scheduler(weak))?;
        for (_, class) in &manager.bindings {
            let directory = manager.data.join(hex_name(class));
            if !directory.exists() {
                continue;
            }
            for entry in std::fs::read_dir(directory)? {
                let path = entry?.path();
                if path.extension().and_then(|s| s.to_str()) != Some("sqlite3") {
                    continue;
                }
                let database = Connection::open(&path)?;
                let has_alarm: bool = database.query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = ?1 AND name = ?2)",
                    params!["table", "alarm"],
                    |row| row.get(0),
                )?;
                if !has_alarm {
                    continue;
                }
                // Stateful Actor: an old-schema file (alarm without gen) is migrated before any query names the column.
                let Some((at, generation)) = migrate_alarm_schema(&database)
                    .and_then(|()| effective_alarm(&database))?
                else {
                    continue;
                };
                let id: String =
                    database
                        .query_row("SELECT v FROM meta WHERE k = ?1", ["id"], |row| row.get(0))?;
                manager.schedule(class, &id, Some((at, generation)));
            }
        }
        Ok(manager)
    }

    /// Registers (or with None cancels) the wake-up time of a stateful actor's pending alarm.
    fn schedule(&self, class: &str, id: &str, at: Option<(i64, i64)>) {
        let Ok(mut alarms) = self.alarms.lock() else {
            return;
        };
        let key = (class.to_owned(), id.to_owned());
        let changed = match at {
            Some((at, generation)) => match alarms.get(&key) {
                Some(wake) if wake.at == at && wake.generation == generation => false,
                _ => {
                    alarms.insert(key, AlarmWake { at, generation, next_try: 0, failures: 0 });
                    true
                }
            },
            None => alarms.remove(&key).is_some(),
        };
        if changed {
            self.alarms_wake.notify_all();
        }
    }

    fn send(self: &Arc<Self>, class: String, id: String, call: Call) -> Result<(), JsErrorBox> {
        if !self.bindings.iter().any(|(_, c)| c == &class) {
            return Err(JsErrorBox::generic("unknown DO class"));
        }
        let mut objects = self
            .objects
            .lock()
            .map_err(|_| JsErrorBox::generic("DO registry poisoned"))?;
        let key = (class.clone(), id.clone());
        // A queue that stopped on an error leaves a closed sender behind; replace it instead of answering "stopped".
        if objects.get(&key).is_some_and(|sender| sender.is_closed()) {
            objects.remove(&key);
        }
        if !objects.contains_key(&key) {
            let (sender, receiver) = mpsc::unbounded_channel();
            let manager = Arc::downgrade(self);
            // The thread owns the queue even while idle; unloading only the isolate avoids an enqueue/expiry race.
            let spawned = Instant::now();
            let (thread_class, thread_id) = (class.clone(), id.clone());
            // A failed spawn is reported to the caller and leaves no registry entry behind.
            std::thread::Builder::new()
                // A constant name: a class holding an interior NUL would make Builder::spawn panic under the objects lock.
                .name("katsudou-actor".to_string())
                .spawn(move || {
                    let (class, id) = (thread_class, thread_id);
                    let runtime = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .expect("DO runtime");
                    runtime.block_on(async {
                        let outcome =
                            run(manager.clone(), class.clone(), id.clone(), receiver, spawned).await;
                        if let Err(error) = outcome {
                            eprintln!("DO {class}/{id} queue failed: {error}");
                            // The receiver is dropped by now, so a closed entry is this queue's own.
                            if let Some(owner) = manager.upgrade() {
                                if let Ok(mut objects) = owner.objects.lock() {
                                    let key = (class.clone(), id.clone());
                                    if objects.get(&key).is_some_and(|s| s.is_closed()) {
                                        objects.remove(&key);
                                    }
                                }
                            }
                        }
                    });
                })
                .map_err(|error| JsErrorBox::generic(format!("DO thread not started: {error}")))?;
            objects.insert(key.clone(), sender);
        }
        let sender = &objects[&key];
        sender
            .send(call)
            .map_err(|_| JsErrorBox::generic("DO thread stopped"))
    }
}

/// Scheduler entry of a Stateful Actor's pending alarm. It stays until the actor itself withdraws it (it took the
/// delivery, or the row is gone), so a dispatch that never reached the actor is retried with backoff.
#[derive(Clone, Copy)]
struct AlarmWake {
    at: i64,
    generation: i64,
    next_try: i64,
    failures: u32,
}

/// Enqueues an ordinary `__alarm` call at the due time, spawning the stateful actor if it retired.
fn alarm_scheduler(manager: Weak<Manager>) {
    loop {
        let Some(owner) = manager.upgrade() else {
            return;
        };
        let due: Vec<(String, String, i64)> = {
            let Ok(mut alarms) = owner.alarms.lock() else {
                return;
            };
            let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
            let due: Vec<_> = alarms
                .iter()
                .filter(|(_, wake)| wake.at <= now && wake.next_try <= now)
                .map(|(key, wake)| (key.0.clone(), key.1.clone(), wake.generation))
                .collect();
            for (class, id, _) in &due {
                // Not removed: the actor withdraws the entry once it owns the delivery. Re-dispatch after a pause.
                if let Some(wake) = alarms.get_mut(&(class.clone(), id.clone())) {
                    wake.next_try = now + 1000;
                }
            }
            if due.is_empty() {
                let wait = alarms.values().map(|wake| (wake.at.max(wake.next_try) - now).max(1) as u64).min().unwrap_or(1000).min(1000);
                let _ = owner.alarms_wake.wait_timeout(alarms, Duration::from_millis(wait));
            }
            due
        };
        for (class, id, generation) in due {
            let (reply, _) = oneshot::channel();
            let call = Call { method: "__alarm".into(), args: "[]".into(), expect: Some(generation), reply };
            if let Err(error) = owner.send(class.clone(), id.clone(), call) {
                eprintln!("DO {class}/{id} alarm not delivered: {error}");
                if let Ok(mut alarms) = owner.alarms.lock() {
                    if let Some(wake) = alarms.get_mut(&(class.clone(), id.clone())) {
                        wake.failures = wake.failures.saturating_add(1);
                        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
                        wake.next_try = now + (1000i64 << wake.failures.min(6));
                    }
                }
            }
        }
    }
}

/// Katsudou.lock state of one stateful actor: FIFO per key, one holder at a time. Shared by every heap of the actor
/// (all on the actor's thread); a heap's locks are released when the heap is disposed.
#[derive(Default)]
struct Locks {
    keys: RefCell<HashMap<String, KeyLock>>,
    next: Cell<u32>,
}

#[derive(Default)]
struct KeyLock {
    /// (heap, token) of the holder.
    holder: Option<(u32, u32)>,
    queue: VecDeque<(u32, u32, oneshot::Sender<()>)>,
}

/// Identifies the heap an op runs in.
struct HeapId(u32);

impl KeyLock {
    /// Hands the lock to the first waiter that is still listening.
    fn pass_on(&mut self) {
        self.holder = None;
        while let Some((heap, token, wake)) = self.queue.pop_front() {
            if wake.send(()).is_ok() {
                self.holder = Some((heap, token));
                break;
            }
        }
    }
}

impl Locks {
    /// A token and, when the key is taken, a receiver that fires once the lock is this caller's.
    fn acquire(&self, heap: u32, key: &str) -> Result<(u32, Option<oneshot::Receiver<()>>), JsErrorBox> {
        let mut keys = self.keys.borrow_mut();
        let entry = keys.entry(key.to_string()).or_default();
        if entry.holder.is_some_and(|(h, _)| h == heap) || entry.queue.iter().any(|(h, _, _)| *h == heap) {
            return Err(JsErrorBox::generic(format!("katsudou lock already held by this invocation: {key}")));
        }
        let token = self.next.get();
        self.next.set(token.wrapping_add(1));
        if entry.holder.is_none() && entry.queue.is_empty() {
            entry.holder = Some((heap, token));
            return Ok((token, None));
        }
        let (wake, wait) = oneshot::channel();
        entry.queue.push_back((heap, token, wake));
        Ok((token, Some(wait)))
    }

    /// Idempotent: only the holder with this token releases.
    fn release(&self, heap: u32, key: &str, token: u32) {
        let mut keys = self.keys.borrow_mut();
        if let Some(entry) = keys.get_mut(key) {
            if entry.holder == Some((heap, token)) {
                entry.pass_on();
            }
            if entry.holder.is_none() && entry.queue.is_empty() {
                keys.remove(key);
            }
        }
    }

    /// The heap is gone: drop its waiting acquisitions and release what it holds.
    fn release_all(&self, heap: u32) {
        let mut keys = self.keys.borrow_mut();
        for entry in keys.values_mut() {
            entry.queue.retain(|(h, _, _)| *h != heap);
            if entry.holder.is_some_and(|(h, _)| h == heap) {
                entry.pass_on();
            }
        }
        keys.retain(|_, entry| entry.holder.is_some() || !entry.queue.is_empty());
    }
}

#[op2]
#[smi]
async fn op_k_lock_acquire(state: Rc<RefCell<OpState>>, #[string] key: String) -> Result<u32, JsErrorBox> {
    let (locks, heap) = {
        let state = state.borrow();
        let locks = state
            .try_borrow::<Rc<Locks>>()
            .cloned()
            .ok_or_else(|| JsErrorBox::generic("Katsudou.lock is only available inside a stateful actor"))?;
        (locks, state.try_borrow::<HeapId>().map_or(0, |h| h.0))
    };
    let (token, wait) = locks.acquire(heap, &key)?;
    if let Some(wait) = wait {
        wait.await.map_err(|_| JsErrorBox::generic("katsudou lock abandoned"))?;
    }
    Ok(token)
}

#[op2(fast)]
fn op_k_lock_release(state: &OpState, #[string] key: &str, #[smi] token: u32) {
    if let Some(locks) = state.try_borrow::<Rc<Locks>>() {
        locks.release(state.try_borrow::<HeapId>().map_or(0, |h| h.0), key, token);
    }
}

pub(crate) fn install(state: &mut OpState, manager: Arc<Manager>, conn: Option<Rc<Connection>>) {
    state.put(manager);
    if let Some(conn) = conn {
        state.put(conn);
    }
}

fn sql(error: rusqlite::Error) -> JsErrorBox {
    JsErrorBox::generic(format!("DO store: {error}"))
}
fn conn(state: &OpState) -> Result<&Connection, JsErrorBox> {
    state
        .try_borrow::<Rc<Connection>>()
        .map(|c| &**c)
        .ok_or_else(|| JsErrorBox::generic("storage is only available inside a DO"))
}

/// Per-isolate stateful actor transaction state shared between the ops and the driver loop in run().
#[derive(Default)]
struct Tx {
    /// A BEGIN IMMEDIATE is open on the isolate's connection.
    open: Cell<bool>,
    /// A COMMIT happened since the driver last looked.
    committed: Cell<bool>,
    /// Pending waitUntil promises.
    waiting: Cell<i64>,
    /// A COMMIT failed; the driver resets the isolate.
    /// Latched until the isolate is dropped: later writes and egress are refused.
    failed: RefCell<Option<String>>,
    /// Open transactionSync savepoints; egress is refused while it is above zero.
    depth: Cell<u32>,
    /// Generation of the alarm row a running `alarm()` handler was delivered (hidden from getAlarm, preserved in
    /// `alarm_delivery` when the handler replaces or deletes the row, so a crash redelivers it).
    delivering: Cell<Option<i64>>,
    /// Stateful Actor: the current alarm() attempt has set or deleted the alarm; until then getAlarm reports none, even
    /// when an earlier attempt's replacement is durable.
    attempt_set: Cell<bool>,
    /// Finished handler results waiting for the driver's commit and reply.
    settled: RefCell<Vec<(u32, String)>>,
}

// The first write after a commit opens the transaction lazily. A write made after an egress op (call, fetch) in the
// same synchronous turn lands in a separate commit: deno_core 0.413 has no hook before microtasks, so the commit
// that the egress forced cannot be deferred past the code that follows it.
fn ensure_begin(state: &OpState) -> Result<&Connection, JsErrorBox> {
    let connection = conn(state)?;
    if let Some(tx) = state.try_borrow::<Rc<Tx>>() {
        check_latch(tx)?;
        latch_if_rolled_back(tx, connection, "transaction rolled back")?;
        if !tx.open.get() {
            connection.execute_batch("BEGIN IMMEDIATE").map_err(sql)?;
            tx.open.set(true);
        }
    }
    Ok(connection)
}

/// SQLite can end the open transaction by itself (SQLITE_FULL, IOERR on a read, ...) while `open` stays true; the next
/// write would autocommit alone. Detect that (open but autocommit) and latch the failure for the Stateful Actor.
fn latch_if_rolled_back(tx: &Tx, connection: &Connection, why: &str) -> Result<(), JsErrorBox> {
    if tx.open.get() && connection.is_autocommit() {
        tx.open.set(false);
        let message = format!("DO transaction failed: {why}");
        *tx.failed.borrow_mut() = Some(message.clone());
        return Err(JsErrorBox::generic(message));
    }
    Ok(())
}

fn check_latch(tx: &Tx) -> Result<(), JsErrorBox> {
    match tx.failed.borrow().as_ref() {
        Some(message) => Err(JsErrorBox::generic(message.clone())),
        None => Ok(()),
    }
}

/// Runs one statement. SQLite may roll the transaction back by itself on an error (SQLITE_FULL and friends) while
/// `open` stays true; the next write would then autocommit alone, so that case latches the failure.
fn run_sql<T>(
    state: &OpState,
    connection: &Connection,
    f: impl FnOnce(&Connection) -> rusqlite::Result<T>,
) -> Result<T, JsErrorBox> {
    f(connection).map_err(|error| {
        if let Some(tx) = state.try_borrow::<Rc<Tx>>() {
            let _ = latch_if_rolled_back(tx, connection, &error.to_string());
        }
        sql(error)
    })
}

fn commit_now(state: &OpState) -> Result<(), JsErrorBox> {
    let Some(tx) = state.try_borrow::<Rc<Tx>>() else {
        return Ok(());
    };
    check_latch(tx)?;
    if !tx.open.get() {
        return Ok(());
    }
    let connection = conn(state)?;
    // Test-only failure injection (debug builds): a stored "__fail_commit" key turns the commit into a failure.
    let injected = cfg!(debug_assertions)
        && std::env::var_os("KATSUDOU_DO_FAIL_COMMIT").is_some()
        && connection
            .query_row("SELECT 1 FROM kv WHERE key = '__fail_commit'", [], |_| Ok(()))
            .optional()
            .ok()
            .flatten()
            .is_some();
    let outcome = if injected {
        let _ = connection.execute_batch("ROLLBACK");
        Err("injected COMMIT failure".to_owned())
    } else {
        connection.execute_batch("COMMIT").map_err(|e| e.to_string())
    };
    tx.open.set(false);
    match outcome {
        Ok(()) => {
            tx.committed.set(true);
            Ok(())
        }
        Err(error) => {
            let _ = connection.execute_batch("ROLLBACK");
            let message = format!("DO transaction failed: {error}");
            *tx.failed.borrow_mut() = Some(message.clone());
            Err(JsErrorBox::generic(message))
        }
    }
}

/// Commits before anything leaves the isolate (output gate); a no-op outside a stateful actor.
pub(crate) fn commit_before_egress(state: &OpState) -> Result<(), JsErrorBox> {
    if let Some(tx) = state.try_borrow::<Rc<Tx>>() {
        check_latch(tx)?;
        if tx.depth.get() > 0 {
            return Err(JsErrorBox::generic("egress inside transactionSync is not allowed"));
        }
    }
    commit_now(state)
}

#[op2]
#[serde]
fn op_k_do_bindings(state: &OpState) -> Vec<(String, String)> {
    state
        .try_borrow::<Arc<Manager>>()
        .map(|m| m.bindings.clone())
        .unwrap_or_default()
}

#[op2]
#[string]
async fn op_k_do_call(
    state: Rc<RefCell<OpState>>,
    #[string] class: String,
    #[string] id: String,
    #[string] method: String,
    #[string] args: String,
) -> Result<String, JsErrorBox> {
    let manager = {
        let state = state.borrow();
        commit_before_egress(&state)?;
        state.borrow::<Arc<Manager>>().clone()
    };
    let (reply, answer) = oneshot::channel();
    manager.send(
        class,
        id,
        Call {
            method,
            args,
            expect: None,
            reply,
        },
    )?;
    answer
        .await
        .map_err(|_| JsErrorBox::generic("DO dropped RPC"))?
        .map_err(JsErrorBox::generic)
}

#[op2]
#[string]
fn op_k_do_get(state: &OpState, #[string] key: String) -> Result<Option<String>, JsErrorBox> {
    let connection = conn(state)?;
    if let Some(tx) = state.try_borrow::<Rc<Tx>>() {
        check_latch(tx)?;
    }
    let value: Option<Vec<u8>> = run_sql(state, connection, |c| {
        // Test-only (debug builds): reading this key rolls the transaction back and fails, like SQLite does on a read IOERR.
        if cfg!(debug_assertions)
            && key == "__rollback_on_read"
            && std::env::var_os("KATSUDOU_DO_ROLLBACK_ON_READ").is_some()
        {
            c.execute_batch("ROLLBACK")?;
            return Err(rusqlite::Error::InvalidQuery);
        }
        c.query_row("SELECT value FROM kv WHERE key = ?1", [key], |r| r.get(0)).optional()
    })?;
    value
        .map(String::from_utf8)
        .transpose()
        .map_err(|error| JsErrorBox::generic(error.to_string()))
}

#[op2(fast)]
fn op_k_do_put(
    state: &OpState,
    #[string] key: String,
    #[string] value: String,
) -> Result<(), JsErrorBox> {
    run_sql(state, ensure_begin(state)?, |c| {
        c.execute(
            "INSERT OR REPLACE INTO kv(key, value) VALUES (?1, ?2)",
            params![key, value.as_bytes()],
        )
    })?;
    Ok(())
}

#[op2(fast)]
fn op_k_do_delete(state: &OpState, #[string] key: String) -> Result<bool, JsErrorBox> {
    Ok(run_sql(state, ensure_begin(state)?, |c| c.execute("DELETE FROM kv WHERE key = ?1", [key]))? != 0)
}

#[op2]
#[serde]
fn op_k_do_list(state: &OpState) -> Result<Vec<(String, String)>, JsErrorBox> {
    let connection = conn(state)?;
    if let Some(tx) = state.try_borrow::<Rc<Tx>>() {
        check_latch(tx)?;
    }
    let rows = run_sql(state, connection, |c| {
        let mut stmt = c.prepare("SELECT key, value FROM kv ORDER BY key")?;
        stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()
    })?;
    rows.into_iter()
        .map(|(key, value)| {
            Ok((
                key,
                String::from_utf8(value).map_err(|error| JsErrorBox::generic(error.to_string()))?,
            ))
        })
        .collect()
}

#[op2(fast)]
fn op_k_do_control(state: &OpState, action: u32) -> Result<(), JsErrorBox> {
    let command = match action {
        0 => "SAVEPOINT k_do_sync",
        1 => "RELEASE k_do_sync",
        2 => "ROLLBACK TO k_do_sync; RELEASE k_do_sync",
        3 => "DELETE FROM kv",
        _ => return Err(JsErrorBox::generic("unknown storage action")),
    };
    // SAVEPOINT must sit inside the lazily opened transaction; RELEASE leaves that outer transaction open.
    let connection = if matches!(action, 0 | 3) {
        ensure_begin(state)?
    } else {
        conn(state)?
    };
    run_sql(state, connection, |c| c.execute_batch(command))?;
    if let Some(tx) = state.try_borrow::<Rc<Tx>>() {
        match action {
            0 => tx.depth.set(tx.depth.get() + 1),
            1 | 2 => tx.depth.set(tx.depth.get().saturating_sub(1)),
            _ => {}
        }
    }
    Ok(())
}

#[op2(fast)]
fn op_k_do_settle(state: &OpState, id: u32, #[string] text: String) {
    if let Some(tx) = state.try_borrow::<Rc<Tx>>() {
        tx.settled.borrow_mut().push((id, text));
    }
}

#[op2(fast)]
fn op_k_do_waiting(state: &OpState, delta: i32) {
    if let Some(tx) = state.try_borrow::<Rc<Tx>>() {
        tx.waiting.set(tx.waiting.get() + i64::from(delta));
    }
}

/// The pending alarm as (time, generation). Every setAlarm writes a new generation, so a replacement is distinguishable
/// from the alarm that was delivered even when the timestamp is the same.
fn alarm_at(database: &Connection) -> Result<Option<(i64, i64)>, rusqlite::Error> {
    database
        .query_row("SELECT at, gen FROM alarm WHERE id = ?1", [1], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()
}

/// The alarm the actor must (re)deliver: an interrupted delivery first, otherwise the pending row.
fn effective_alarm(database: &Connection) -> Result<Option<(i64, i64)>, rusqlite::Error> {
    database
        .query_row(
            "SELECT at, gen FROM (SELECT 0 AS p, at, gen FROM alarm_delivery UNION ALL SELECT 1, at, gen FROM alarm) ORDER BY p LIMIT 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
}

/// Stateful Actor: before a running alarm handler replaces or deletes the delivered row, keep that delivery durable
/// in the same transaction, so the handler's write and the preserved delivery commit (or vanish) together.
fn preserve_delivery(state: &OpState, c: &Connection) -> Result<(), rusqlite::Error> {
    if let Some(tx) = state.try_borrow::<Rc<Tx>>() {
        if let Some(generation) = tx.delivering.get() {
            c.execute(
                "INSERT OR IGNORE INTO alarm_delivery(id, at, gen) SELECT id, at, gen FROM alarm WHERE id = ?1 AND gen = ?2",
                params![1, generation],
            )?;
        }
    }
    Ok(())
}

#[op2]
#[serde]
fn op_k_do_alarm_get(state: &OpState) -> Result<Option<i64>, JsErrorBox> {
    let pending_hidden = state
        .try_borrow::<Rc<Tx>>()
        .is_some_and(|tx| tx.delivering.get().is_some() && !tx.attempt_set.get());
    if pending_hidden {
        return Ok(None);
    }
    Ok(alarm_at(conn(state)?).map_err(sql)?.map(|(at, _)| at))
}

#[op2(fast)]
fn op_k_do_alarm_set(state: &OpState, at: f64) -> Result<(), JsErrorBox> {
    run_sql(state, ensure_begin(state)?, |c| {
        preserve_delivery(state, c)?;
        if let Some(tx) = state.try_borrow::<Rc<Tx>>() {
            tx.attempt_set.set(true);
        }
        c.execute(
            "INSERT OR REPLACE INTO alarm(id, at, gen) VALUES (?1, ?2, random())",
            params![1, at as i64],
        )
    })?;
    Ok(())
}

/// Stateful Actor: egress inside transactionSync is refused synchronously, before a body is read.
#[op2(fast)]
fn op_k_do_depth_check(state: &OpState) -> Result<(), JsErrorBox> {
    if let Some(tx) = state.try_borrow::<Rc<Tx>>() {
        if tx.depth.get() > 0 {
            return Err(JsErrorBox::generic("egress inside transactionSync is not allowed"));
        }
    }
    Ok(())
}

#[op2(fast)]
fn op_k_do_alarm_delete(state: &OpState) -> Result<(), JsErrorBox> {
    run_sql(state, ensure_begin(state)?, |c| {
        preserve_delivery(state, c)?;
        if let Some(tx) = state.try_borrow::<Rc<Tx>>() {
            tx.attempt_set.set(true);
        }
        c.execute("DELETE FROM alarm WHERE id = ?1", [1])
    })?;
    Ok(())
}

extension!(
    katsudou_durable,
    ops = [
        op_k_do_bindings,
        op_k_do_call,
        op_k_do_get,
        op_k_do_put,
        op_k_do_delete,
        op_k_do_list,
        op_k_do_control,
        op_k_do_depth_check,
        op_k_do_alarm_get,
        op_k_do_alarm_set,
        op_k_do_alarm_delete,
        op_k_do_settle,
        op_k_do_waiting,
        op_k_lock_acquire,
        op_k_lock_release
    ]
);
pub(crate) fn extension() -> deno_core::Extension {
    katsudou_durable::init()
}

/// Lowercase hex SHA-256: app, class and id all name their storage this way, independent of filesystem case rules and length limits.
fn hex_name(text: &str) -> String {
    sha2::Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Creates or upgrades the alarm tables: shared by startup recovery and object open.
fn migrate_alarm_schema(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS alarm(id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER, gen INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS alarm_delivery(id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER, gen INTEGER NOT NULL);")?;
    let has_gen: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('alarm') WHERE name = 'gen')", [], |row| row.get(0))?;
    if !has_gen {
        conn.execute_batch("ALTER TABLE alarm ADD COLUMN gen INTEGER NOT NULL DEFAULT 0")?;
    }
    Ok(())
}

fn open_object(manager: &Manager, class: &str, id: &str) -> Result<Connection, AnyError> {
    let dir = manager.data.join(hex_name(class));
    std::fs::create_dir_all(&dir)?;
    // A hash keeps the file name short and distinct on case-insensitive volumes; meta.id keeps the real id.
    let name = hex_name(id);
    let conn = Connection::open(dir.join(format!("{name}.sqlite3")))?;
    conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value BLOB);")?;
    conn.execute_batch("CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);")?;
    migrate_alarm_schema(&conn)?;
    conn.execute(
        "INSERT OR REPLACE INTO meta(k, v) VALUES (?1, ?2)",
        params!["id", id],
    )?;
    Ok(conn)
}

/// A fresh heap for one invocation: restored from the bundle snapshot (or a cold runtime when the bundle cannot be
/// snapshotted), sharing the actor's connection but owning its own transaction state.
async fn start(
    manager: Arc<Manager>,
    class: &str,
    id: &str,
    heap_id: u32,
    conn: Rc<Connection>,
    locks: Rc<Locks>,
) -> Result<Heap, AnyError> {
    let config = WorkerConfig {
        vars: manager.vars.clone(),
        assets_dir: manager.assets.clone(),
    };
    let tx = Rc::new(Tx::default());
    let database = conn.clone();
    let runtime = {
        let manager = manager.clone();
        let tx = tx.clone();
        let locks = locks.clone();
        crate::heap::fresh(&manager.dir.clone(), &manager.main.clone(), config, None, &move |state| {
            install(state, manager.clone(), Some(conn.clone()));
            state.put(tx.clone());
            state.put(locks.clone());
            state.put(HeapId(heap_id));
        })
        .await?
    };
    let mut heap = Heap { id: heap_id, runtime: std::mem::ManuallyDrop::new(runtime), tx, locks, replied: None, quiet: false };
    let init = format!("__kDoInit({}, {})", serde_json::to_string(class)?, serde_json::to_string(id)?);
    // The heap is exited; dropping it bare aborts the process, so a failed identity script disposes it properly.
    if let Err(error) = heap.in_isolate(|rt| rt.execute_script("<DO identity>", init)) {
        heap.dispose(&database);
        return Err(error.into());
    }
    Ok(heap)
}

/// A call that has entered the isolate and not yet been answered.
struct Inflight {
    reply: oneshot::Sender<Result<String, String>>,
    alarm: Option<(i64, i64)>,
    cold: Option<Instant>,
    heap: u32,
}

/// One invocation's heap. Many may be alive at once (a call waiting on egress, waitUntil work, a re-entrant call), but
/// only one runs a turn at a time and every turn ends with a commit, so no transaction spans heaps.
struct Heap {
    id: u32,
    /// Dropped only by `Drop for Heap`, which enters the isolate first; an exited runtime dropped bare aborts V8.
    runtime: std::mem::ManuallyDrop<JsRuntime>,
    tx: Rc<Tx>,
    locks: Rc<Locks>,
    /// When the handler's reply was sent; the invocation cap counts from here.
    replied: Option<tokio::time::Instant>,
    /// The event loop drained: nothing is left to run in this heap.
    quiet: bool,
}

impl Heap {
    /// Runs `f` with this heap's isolate entered, then leaves it again.
    fn in_isolate<R>(&mut self, f: impl FnOnce(&mut JsRuntime) -> R) -> R {
        unsafe { self.runtime.v8_isolate().enter() };
        let out = f(&mut self.runtime);
        unsafe { self.runtime.v8_isolate().exit() };
        out
    }

    /// Drops the heap; an open transaction is rolled back so the next heap starts from committed state.
    fn dispose(self, database: &Connection) {
        if self.tx.open.get() {
            let _ = database.execute_batch("ROLLBACK");
            self.tx.open.set(false);
        }
        drop(self);
    }
}

impl Drop for Heap {
    /// Every exit path (disposal, a failed actor loop, a panic unwinding) tears the runtime down inside its isolate.
    fn drop(&mut self) {
        // Timers die with the runtime; only then do its locks pass to the next waiter.
        unsafe {
            self.runtime.v8_isolate().enter();
            std::mem::ManuallyDrop::drop(&mut self.runtime);
        }
        self.locks.release_all(self.id);
    }
}

/// Alarm retry state: a failed alarm backs off 1s, 2s, ... and is dropped after 6 failures.
#[derive(Default)]
struct Scheduler {
    failures: u32,
    retry_at: Option<tokio::time::Instant>,
}

impl Scheduler {
    fn ok(&mut self) {
        self.failures = 0;
        self.retry_at = None;
    }

    fn fail(&mut self, database: &Connection, label: &str, what: &str, why: &str, generation: Option<i64>) {
        self.failures += 1;
        eprintln!("DO {label} {what} attempt {} failed: {why}", self.failures);
        if self.failures >= 6 {
            // Only the delivered generation: a replacement set by the failing handler survives.
            if let Some(generation) = generation {
                let _ = database.execute("DELETE FROM alarm WHERE id = ?1 AND gen = ?2", params![1, generation]);
                let _ = database.execute("DELETE FROM alarm_delivery WHERE id = ?1 AND gen = ?2", params![1, generation]);
            }
            self.ok();
        } else {
            // Debug builds only: KATSUDOU_DO_BACKOFF_MS shortens the base delay so retry exhaustion is testable.
            let base = if cfg!(debug_assertions) {
                std::env::var("KATSUDOU_DO_BACKOFF_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(1000)
            } else {
                1000
            };
            self.retry_at = Some(
                tokio::time::Instant::now() + Duration::from_millis(base << (self.failures - 1)),
            );
        }
    }
}

enum Turn {
    /// Something committed or settled; poll again.
    Progress,
    /// The event loop has nothing left to do (an error is a background failure to log).
    Quiet,
    /// A background failure (unhandled rejection, throwing timer): log it and keep polling; the instance survives.
    Background(String),
    /// A COMMIT failed: reject every in-flight call and rebuild the isolate.
    Reset(String),
}

/// A call whose heap is still starting: a cold module evaluation may wait on a lock an older heap holds, so the
/// driver keeps polling the older heaps and timers while this future is pending.
struct PendingStart<'a> {
    start: std::pin::Pin<Box<dyn std::future::Future<Output = Result<Heap, AnyError>> + 'a>>,
    call: Call,
    is_alarm: bool,
    fired: Option<(i64, i64)>,
    heap_id: u32,
    cold: Instant,
}

enum Event {
    Alarm,
    Started(usize, Result<Heap, AnyError>),
    Job(Option<Call>),
    Idle,
    Cap,
    Turn(u32, Turn),
}

/// Runs after every event-loop poll: commits, then answers the calls whose handlers finished.
/// The commit comes first so a caller never sees a reply for a write that is not durable (output gate).
fn settle_turn(
    iso: &mut Heap,
    inflight: &mut HashMap<u32, Inflight>,
    database: &Connection,
    sched: &mut Scheduler,
    label: &str,
) -> Result<bool, String> {
    if let Some(error) = iso.tx.failed.borrow_mut().take() {
        return Err(error);
    }
    let settled: Vec<(u32, String)> = iso.tx.settled.borrow_mut().drain(..).collect();
    let mut results = Vec::new();
    for (id, text) in settled {
        if let Some(call) = inflight.remove(&id) {
            let ok = serde_json::from_str::<serde_json::Value>(&text)
                .ok()
                .and_then(|v| v.get("ok").and_then(|v| v.as_bool()))
                .unwrap_or(false);
            results.push((call, text, ok));
        }
    }
    let committed: Result<(), String> = (|| {
        let state = iso.runtime.op_state();
        let state = state.borrow();
        for (call, _, ok) in &results {
            if let (Some((_, generation)), true) = (call.alarm, ok) {
                // The row is consumed only once the handler succeeded; a replacement has another generation and stays.
                let c = ensure_begin(&state).map_err(|e| e.to_string())?;
                c.execute("DELETE FROM alarm WHERE id = ?1 AND gen = ?2", params![1, generation])
                    .map_err(|e| e.to_string())?;
                c.execute("DELETE FROM alarm_delivery WHERE id = ?1 AND gen = ?2", params![1, generation])
                    .map_err(|e| e.to_string())?;
            }
        }
        commit_now(&state).map_err(|e| e.to_string())
    })();
    if let Err(error) = committed {
        for (call, _, _) in results {
            if let Some((_, generation)) = call.alarm {
                sched.fail(database, label, "alarm", &error, Some(generation));
            }
            let _ = call.reply.send(Err(error.clone()));
        }
        return Err(error);
    }
    let any = !results.is_empty();
    if any && iso.replied.is_none() {
        iso.replied = Some(tokio::time::Instant::now());
    }
    if results.iter().any(|(call, _, _)| call.alarm.is_some()) {
        iso.tx.delivering.set(None);
    }
    for (call, text, ok) in results {
        if let Some((_, generation)) = call.alarm {
            if ok {
                sched.ok();
            } else {
                sched.fail(database, label, "alarm", &text, Some(generation));
            }
        }
        if let Some(cold) = call.cold {
            eprintln!("LOG do-cold-start-ms {}", cold.elapsed().as_millis());
        }
        let _ = call.reply.send(Ok(text));
    }
    Ok(iso.tx.committed.replace(false) || any)
}

/// Disposes one heap (rolling back anything uncommitted) and rejects its in-flight calls; other heaps are unaffected.
fn reset(
    heaps: &mut Vec<Heap>,
    heap_id: u32,
    inflight: &mut HashMap<u32, Inflight>,
    error: &str,
    sched: &mut Scheduler,
    database: &Connection,
    label: &str,
) {
    eprintln!("DO {label} reset: {error}");
    if let Some(at) = heaps.iter().position(|h| h.id == heap_id) {
        heaps.remove(at).dispose(database);
    }
    let ids: Vec<u32> = inflight.iter().filter(|(_, c)| c.heap == heap_id).map(|(k, _)| *k).collect();
    for id in ids {
        if let Some(call) = inflight.remove(&id) {
            if let Some((_, generation)) = call.alarm {
                sched.fail(database, label, "alarm", error, Some(generation));
            }
            let _ = call.reply.send(Err(error.to_owned()));
        }
    }
}

/// A failed commit poisons the whole actor: every heap is disposed and every in-flight call rejected.
fn reset_all(
    heaps: &mut Vec<Heap>,
    inflight: &mut HashMap<u32, Inflight>,
    error: &str,
    sched: &mut Scheduler,
    database: &Connection,
    label: &str,
) {
    let ids: Vec<u32> = heaps.iter().map(|h| h.id).collect();
    for id in ids {
        reset(heaps, id, inflight, error, sched, database, label);
    }
}

async fn run(
    manager: Weak<Manager>,
    class: String,
    id: String,
    mut receiver: mpsc::UnboundedReceiver<Call>,
    spawned: Instant,
) -> Result<(), AnyError> {
    let database = match manager.upgrade() {
        Some(owner) => Rc::new(open_object(&owner, &class, &id)?),
        None => return Ok(()),
    };
    let label = format!("{class}/{id}");
    let mut sched = Scheduler::default();
    let mut seen_alarm: Option<(i64, i64)> = None;
    // A retry timer of this actor already enqueued an `__alarm` call that has not run yet.
    let mut queued_alarm = false;
    let mut first_spawn = Some(spawned);
    let mut heaps: Vec<Heap> = Vec::new();
    let locks = Rc::new(Locks::default());
    let mut next_heap = 0u32;
    let mut inflight: HashMap<u32, Inflight> = HashMap::new();
    let mut next_call = 0u32;
    let mut carried: Option<Call> = None;
    let mut pending: Vec<PendingStart> = Vec::new();
    loop {
        let (idle, owner) = match manager.upgrade() {
            Some(owner) => (owner.idle, owner),
            None => break,
        };
        // Dispose heaps that have nothing left to run, or whose invocation outlived the cap after its reply.
        {
            let now = tokio::time::Instant::now();
            let cap = crate::heap::cap();
            let stale: Vec<(u32, bool)> = heaps
                .iter()
                .filter_map(|h| {
                    let capped = h.replied.is_some_and(|t| t + cap <= now);
                    let drained = h.quiet && !h.tx.open.get();
                    (capped || drained).then(|| (h.id, inflight.values().any(|c| c.heap == h.id)))
                })
                .collect();
            for (heap_id, has_call) in stale {
                if has_call {
                    reset(&mut heaps, heap_id, &mut inflight, "handler did not settle", &mut sched, &database, &label);
                } else if let Some(at) = heaps.iter().position(|h| h.id == heap_id) {
                    heaps.remove(at).dispose(&database);
                }
            }
        }
        let cap_deadline = heaps.iter().filter_map(|h| h.replied.map(|t| t + crate::heap::cap())).min();
        let cap_timer = tokio::time::sleep_until(cap_deadline.unwrap_or_else(|| tokio::time::Instant::now() + Duration::from_secs(3600)));
        tokio::pin!(cap_timer);
        let scheduled = effective_alarm(&database)?;
        let alarm_inflight = inflight.values().any(|call| call.alarm.is_some()) || pending.iter().any(|p| p.fired.is_some());
        // A new alarm row (set by a handler or by the timer firing) starts a fresh backoff.
        if !alarm_inflight && scheduled != seen_alarm {
            sched.ok();
            seen_alarm = scheduled;
        }
        // The shared scheduler owns the due time, so it can wake this actor after it retired; the local timer
        // only drives the retry backoff.
        match (scheduled, alarm_inflight, sched.retry_at) {
            (Some(row), false, None) => owner.schedule(&class, &id, Some(row)),
            _ => owner.schedule(&class, &id, None),
        }
        let alarm_deadline = sched
            .retry_at
            .unwrap_or_else(|| tokio::time::Instant::now() + Duration::from_secs(3600));
        let alarm_timer = tokio::time::sleep_until(alarm_deadline);
        tokio::pin!(alarm_timer);
        let deadline = tokio::time::sleep(idle);
        tokio::pin!(deadline);
        let event = if let Some(late) = carried.take() {
            Event::Job(Some(late))
        } else {
            tokio::select! {
                _ = &mut alarm_timer, if scheduled.is_some() && sched.retry_at.is_some() && !queued_alarm && !alarm_inflight => Event::Alarm,
                job = receiver.recv() => Event::Job(job),
                _ = &mut cap_timer, if cap_deadline.is_some() => Event::Cap,
                _ = &mut deadline, if inflight.is_empty() && heaps.is_empty() && pending.is_empty() => Event::Idle,
                started = std::future::poll_fn(|cx| {
                    for (at, p) in pending.iter_mut().enumerate() {
                        if let Poll::Ready(result) = p.start.as_mut().poll(cx) {
                            return Poll::Ready((at, result));
                        }
                    }
                    Poll::Pending
                }), if !pending.is_empty() => Event::Started(started.0, started.1),
                turn = async {
                    std::future::poll_fn(|cx| {
                        // One heap runs per turn and settle_turn commits right after, so heaps never share a transaction.
                        for iso in heaps.iter_mut().filter(|h| !h.quiet) {
                            let polled = iso.in_isolate(|rt| rt.poll_event_loop(cx, PollEventLoopOptions::default()));
                            let settled = settle_turn(iso, &mut inflight, &database, &mut sched, &label);
                            let turn = match (polled, settled) {
                                (_, Err(error)) => Turn::Reset(error),
                                (Poll::Ready(Ok(())), Ok(_)) => Turn::Quiet,
                                (Poll::Ready(Err(error)), Ok(_)) => Turn::Background(error.to_string()),
                                (Poll::Pending, Ok(true)) => Turn::Progress,
                                (Poll::Pending, Ok(false)) => continue,
                            };
                            return Poll::Ready((iso.id, turn));
                        }
                        Poll::Pending
                    }).await
                }, if heaps.iter().any(|h| !h.quiet) => Event::Turn(turn.0, turn.1),
            }
        };
        match event {
            Event::Alarm => {
                let owner = manager
                    .upgrade()
                    .ok_or_else(|| JsErrorBox::generic("DO manager stopped"))?;
                let (reply, _) = oneshot::channel();
                owner.send(
                    class.clone(),
                    id.clone(),
                    Call {
                        method: "__alarm".into(),
                        args: "[]".into(),
                        expect: scheduled.map(|(_, generation)| generation),
                        reply,
                    },
                )?;
                queued_alarm = true;
            }
            Event::Cap => {}
            Event::Turn(_, Turn::Progress) => {}
            Event::Turn(heap_id, Turn::Quiet) => {
                if let Some(h) = heaps.iter_mut().find(|h| h.id == heap_id) {
                    h.quiet = true;
                }
            }
            Event::Turn(_, Turn::Background(error)) => eprintln!("DO {label} background error: {error}"),
            Event::Turn(_, Turn::Reset(error)) => {
                reset_all(&mut heaps, &mut inflight, &error, &mut sched, &database, &label);
            }
            Event::Idle => {
                // Idle means no heap is alive, nothing in flight and nothing queued.
                if !heaps.is_empty() || !inflight.is_empty() || !pending.is_empty() {
                    continue;
                }
                if receiver.is_closed() {
                    break;
                }
                // Retire the whole object (thread, runtime, sqlite connection) once nothing is queued. A pending alarm
                // does not keep the thread: the shared scheduler respawns it at the due time. A retry backoff does.
                if sched.retry_at.is_none() && !queued_alarm {
                    let Some(owner) = manager.upgrade() else {
                        break;
                    };
                    let mut objects = owner
                        .objects
                        .lock()
                        .map_err(|_| JsErrorBox::generic("DO registry poisoned"))?;
                    match receiver.try_recv() {
                        Ok(late) => carried = Some(late),
                        Err(mpsc::error::TryRecvError::Empty) => {
                            objects.remove(&(class.clone(), id.clone()));
                            break;
                        }
                        Err(mpsc::error::TryRecvError::Disconnected) => break,
                    }
                }
            }
            Event::Job(None) => break,
            Event::Job(Some(call)) => {
                if call.method == "__wake" {
                    continue;
                }
                let is_alarm = call.method == "__alarm";
                let mut fired = None;
                if is_alarm {
                    queued_alarm = false;
                    // The row is the truth: skip a stale wake-up (alarm gone, moved, already running or backing off).
                    // Stateful Actor: validate the generation and the clock at dequeue, not at the top of the loop.
                    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as i64;
                    let due = effective_alarm(&database)?.filter(|(at, _)| *at <= now);
                    if alarm_inflight || sched.retry_at.is_some_and(|t| t > tokio::time::Instant::now()) {
                        continue;
                    }
                    let Some(row) = due else {
                        continue;
                    };
                    // Stateful Actor: a duplicate wake (a slow cold start made the scheduler re-dispatch) carries the
                    // generation it was queued for; it must not deliver a newer alarm out of order.
                    if call.expect.is_some_and(|expected| expected != row.1) {
                        continue;
                    }
                    fired = Some(row);
                }
                let cold = first_spawn.take().unwrap_or_else(Instant::now);
                let Some(owner) = manager.upgrade() else {
                    break;
                };
                // Every invocation gets its own heap, restored from the bundle snapshot.
                let heap_id = next_heap;
                next_heap = next_heap.wrapping_add(1);
                let start = start(owner, &class, &id, heap_id, database.clone(), locks.clone());
                pending.push(PendingStart { start: Box::pin(start), call, is_alarm, fired, heap_id, cold });
            }
            Event::Started(at, result) => {
                let PendingStart { call, is_alarm, fired, heap_id, cold, .. } = pending.remove(at);
                match result {
                    Ok(heap) => heaps.push(heap),
                    Err(error) => {
                        // No Heap was built, so its Drop never runs: release what the module's top level locked.
                        locks.release_all(heap_id);
                        let _ = call.reply.send(Err(error.to_string()));
                        if is_alarm {
                            sched.fail(&database, &label, "alarm startup", &error.to_string(), fired.map(|(_, generation)| generation));
                        }
                        continue;
                    }
                }
                let Some(iso) = heaps.last_mut() else {
                    continue;
                };
                let call_id = next_call;
                next_call = next_call.wrapping_add(1);
                inflight.insert(
                    call_id,
                    Inflight {
                        reply: call.reply,
                        alarm: fired,
                        cold: Some(cold),
                        heap: heap_id,
                    },
                );
                if is_alarm {
                    sched.retry_at = None;
                    iso.tx.delivering.set(fired.map(|(_, generation)| generation));
                    iso.tx.attempt_set.set(false);
                }
                let entered: Result<(), String> = (|| {
                    // Stateful Actor: persist the delivery at acceptance, so it survives retry backoff and a setAlarm
                    // from an RPC in that window; settle_turn / fail() remove it on success or exhaustion.
                    if let (true, Some((_, generation))) = (is_alarm, fired) {
                        let state = iso.runtime.op_state();
                        let state = state.borrow();
                        let connection = ensure_begin(&state).map_err(|e| e.to_string())?;
                        run_sql(&state, connection, |c| {
                            c.execute(
                                "INSERT OR IGNORE INTO alarm_delivery(id, at, gen) SELECT id, at, gen FROM alarm WHERE id = ?1 AND gen = ?2",
                                params![1, generation],
                            )
                        })
                        .map_err(|e| e.to_string())?;
                    }
                    let script = format!(
                        "__kDoStart({call_id}, {}, {})",
                        serde_json::to_string(&call.method).map_err(|e| e.to_string())?,
                        serde_json::to_string(&call.args).map_err(|e| e.to_string())?
                    );
                    iso.in_isolate(|rt| rt.execute_script("<DO RPC>", script))
                        .map(|_| ())
                        .map_err(|e| e.to_string())
                })();
                if let Err(error) = entered {
                    reset(&mut heaps, heap_id, &mut inflight, &error, &mut sched, &database, &label);
                    continue;
                }
                // Drain this call's microtasks now so a later call cannot interleave with them.
                let ready = std::future::poll_fn(|cx| {
                    Poll::Ready(
                        match iso.in_isolate(|rt| rt.poll_event_loop(cx, PollEventLoopOptions::default())) {
                            Poll::Pending => false,
                            Poll::Ready(Ok(())) => true,
                            Poll::Ready(Err(error)) => {
                                // Not quiet: pending timers and fetches still need polling.
                                eprintln!("DO {label} background error: {error}");
                                false
                            }
                        },
                    )
                })
                .await;
                iso.quiet = ready;
                if let Err(error) = settle_turn(iso, &mut inflight, &database, &mut sched, &label) {
                    reset_all(&mut heaps, &mut inflight, &error, &mut sched, &database, &label);
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Guards: a heap dropped on a bail-out path (the actor loop returning an error with heaps alive) must leave its
    // isolate entered and release its locks; dropping the exited runtime bare aborts the process.
    #[test]
    fn dropping_a_live_heap_tears_down_its_isolate_and_releases_locks() {
        let mut runtime = JsRuntime::new(deno_core::RuntimeOptions::default());
        // fresh() hands heaps out exited, as in_isolate expects.
        unsafe { runtime.v8_isolate().exit() };
        let locks = Rc::new(Locks::default());
        assert!(locks.acquire(7, "k").unwrap().1.is_none());
        let heap = Heap {
            id: 7,
            runtime: std::mem::ManuallyDrop::new(runtime),
            tx: Rc::new(Tx::default()),
            locks: locks.clone(),
            replied: None,
            quiet: false,
        };
        drop(heap);
        assert!(locks.acquire(8, "k").unwrap().1.is_none(), "the dropped heap still holds its lock");
    }

    // Guards: a heap that asks for a key twice while another heap holds it must be rejected the second time,
    // otherwise it queues behind itself and waits on its own earlier grant forever.
    #[test]
    fn second_queued_request_from_the_same_heap_rejects() {
        let locks = Locks::default();
        assert!(locks.acquire(1, "k").unwrap().1.is_none());
        let first = locks.acquire(2, "k").unwrap();
        assert!(first.1.is_some());
        assert!(locks.acquire(2, "k").is_err(), "heap 2 queued behind itself");
    }
}

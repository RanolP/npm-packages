use crate::AnyError;
use crate::actor::{ActorKey, ActorWorker, Finished, bundle_digest, store_path};
use crate::describe::DescribeWorker;
use crate::external::External;
use crate::intent::{Created, IntentDb, Invocation, now_ms};
use crate::invocation::os_random;
use crate::journal::hex;
use crate::store::Store;
use axum::Json;
use axum::http::StatusCode;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::sync::{Mutex, oneshot};

type WorkerResult<T> = Result<T, String>;
pub(crate) type JsonResponse = (StatusCode, Json<Value>, Option<String>);

pub(crate) struct Host {
    detached_wake: tokio::sync::Notify,
    scheduler_started: std::sync::atomic::AtomicBool,
    pub(crate) apps: HashMap<String, String>,
    /// sha256 of each app's bundle; every invocation pins its app's digest.
    pub(crate) digests: HashMap<String, String>,
    /// The base directory: where snapshots live and where storage forks are made.
    pub(crate) data_dir: PathBuf,
    /// The directory storage is read from and written to; a fork moves it away from the base.
    active: StdMutex<PathBuf>,
    /// Open forks as (fork directory, directory it was forked from), innermost last.
    forks: StdMutex<Vec<(PathBuf, PathBuf)>>,
    /// Whether the storage fork ops are enabled (--test-mode).
    pub(crate) test_mode: bool,
    /// An actor isolate with no request for this long is dropped.
    pub(crate) idle: Duration,
    pub(crate) describe_workers: Mutex<HashMap<String, DescribeWorker>>,
    pub(crate) workers: Mutex<HashMap<ActorKey, ActorWorker>>,
    /// Held shared by a scheduler pass and exclusively by a storage swap, so a swap never lands
    /// between a pass reading ready rows and finishing them.
    storage_gate: tokio::sync::RwLock<()>,
    /// The host's own connection to intent.db; actor threads open theirs.
    pub(crate) intent: StdMutex<IntentDb>,
    /// process.env per app, from --env APP_ID=KEY=VALUE; an app without entries sees an empty env.
    pub(crate) env: HashMap<String, HashMap<String, String>>,
    /// Read-only npm package directory per app, from --modules APP_ID=DIR.
    pub(crate) modules: HashMap<String, PathBuf>,
    /// Directories child processes may run from and see on PATH, from --path-allow.
    pub(crate) path_allow: Vec<PathBuf>,
    /// Cloudflare Worker apps, from --worker APP_ID=DIR.
    pub(crate) web: HashMap<String, crate::worker::WorkerApp>,
}

/// Copies intent.db and every actor store with its scratch dir. Workflow stores, snapshots and
/// other forks are not storage a fork owns and stay out.
fn copy_storage(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name == "workflows" || name == "snapshots" || name.starts_with(".fork-") || name.starts_with("intent.db") {
            continue;
        }
        if entry.file_type()?.is_dir() {
            copy_tree(&entry.path(), &to.join(&*name))?;
        }
    }
    std::fs::copy(from.join("intent.db"), to.join("intent.db"))?;
    Ok(())
}

fn copy_tree(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

fn stored_response(invocation: &Invocation) -> (StatusCode, Value) {
    let status = invocation
        .response_status
        .and_then(|status| StatusCode::from_u16(status).ok())
        .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let body = invocation
        .response_body
        .as_deref()
        .and_then(|body| serde_json::from_str(body).ok())
        .unwrap_or_else(|| {
            json!({ "error": "actor action failed", "message": invocation.failure_reason })
        });
    (status, body)
}

fn error(status: StatusCode, body: Value) -> JsonResponse {
    (status, Json(body), None)
}

impl Host {
    pub(crate) fn new(
        apps: HashMap<String, String>,
        data_dir: PathBuf,
        idle: Duration,
    ) -> Result<Self, AnyError> {
        let intent = IntentDb::open(&data_dir.join("intent.db"))?;
        let digests = apps
            .iter()
            .map(|(app, bundle)| (app.clone(), bundle_digest(bundle)))
            .collect();
        Ok(Self {
            detached_wake: tokio::sync::Notify::new(),
            scheduler_started: std::sync::atomic::AtomicBool::new(false),
            apps,
            digests,
            active: StdMutex::new(data_dir.clone()),
            forks: StdMutex::new(Vec::new()),
            test_mode: false,
            data_dir,
            idle,
            describe_workers: Mutex::new(HashMap::new()),
            workers: Mutex::new(HashMap::new()),
            storage_gate: tokio::sync::RwLock::new(()),
            intent: StdMutex::new(intent),
            env: HashMap::new(),
            modules: HashMap::new(),
            path_allow: Vec::new(),
            web: HashMap::new(),
        })
    }

    pub(crate) fn active_dir(&self) -> PathBuf {
        self.active.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }

    pub(crate) fn intent_path(&self) -> PathBuf {
        self.active_dir().join("intent.db")
    }

    pub(crate) async fn fork_storage(self: &Arc<Self>) -> WorkerResult<()> {
        self.swap_storage(true).await
    }

    pub(crate) async fn drop_storage_fork(self: &Arc<Self>) -> WorkerResult<()> {
        self.swap_storage(false).await
    }

    /// Forks the active storage into a copy and switches to it, or drops the innermost copy and
    /// switches back. Every actor worker is unloaded first so no SQLite handle spans the swap.
    async fn swap_storage(self: &Arc<Self>, fork: bool) -> WorkerResult<()> {
        let _gate = self.storage_gate.write().await;
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while crate::actor::RUNNING.load(Ordering::SeqCst) > 0 {
            if std::time::Instant::now() >= deadline {
                return Err("storage fork: invocations still running".to_owned());
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let mut workers = self.workers.lock().await;
        let acks: Vec<_> = workers.values().filter_map(ActorWorker::unload).collect();
        for ack in acks {
            let _ = ack.await;
        }
        workers.clear();
        let swapped = self.swap_dirs(fork);
        drop(workers);
        self.wake_detached();
        swapped
    }

    fn swap_dirs(&self, fork: bool) -> WorkerResult<()> {
        let failed = |error: AnyError| format!("storage fork: {error}");
        let current = self.active_dir();
        self.db().checkpoint().map_err(failed)?;
        let mut forks = self.forks.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let (next, entry) = if fork {
            static FORK_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let next = self.data_dir.join(format!(
                ".fork-{}-{}",
                std::process::id(),
                FORK_SEQ.fetch_add(1, Ordering::SeqCst)
            ));
            // create_dir fails on an existing name, so a fork never merges into another's files.
            std::fs::create_dir(&next).map_err(|error| failed(error.into()))?;
            copy_storage(&current, &next).map_err(|error| failed(error.into()))?;
            (next.clone(), Some((next, current)))
        } else {
            let (_, parent) = forks.last().cloned().ok_or("storage fork: no fork to drop")?;
            (parent, None)
        };
        let reopened = IntentDb::open(&next.join("intent.db")).map_err(failed)?;
        *self.db() = reopened;
        *self.active.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = next;
        match entry {
            Some(entry) => forks.push(entry),
            None => {
                if let Some((dropped, _)) = forks.pop() {
                    let _ = std::fs::remove_dir_all(&dropped);
                }
            }
        }
        Ok(())
    }

    fn db(&self) -> std::sync::MutexGuard<'_, IntentDb> {
        self.intent.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    async fn describe_worker_for(
        &self,
        app_id: &str,
        bundle: &str,
    ) -> WorkerResult<DescribeWorker> {
        let mut workers = self.describe_workers.lock().await;
        if let Some(worker) = workers.get(app_id) {
            return Ok(worker.clone());
        }
        let worker = DescribeWorker::spawn(
            app_id.to_owned(),
            bundle.to_owned(),
            self.env.get(app_id).cloned().unwrap_or_default(),
            External::new(self.modules.get(app_id).map(PathBuf::as_path), &self.path_allow, None),
        )
            .map_err(|error| error.to_string())?;
        workers.insert(app_id.to_owned(), worker.clone());
        Ok(worker)
    }

    /// Finds or spawns the actor's worker and enqueues the invocation under the map lock, so an
    /// idle worker deciding to unload cannot miss it.
    async fn submit(
        self: &Arc<Self>,
        invocation: Invocation,
    ) -> WorkerResult<oneshot::Receiver<Finished>> {
        let bundle = self
            .apps
            .get(&invocation.app)
            .ok_or_else(|| "unknown app".to_owned())?;
        let key = (
            invocation.app.clone(),
            invocation.actor_type.clone(),
            invocation.actor_id.clone(),
        );
        let mut workers = self.workers.lock().await;
        if !workers.contains_key(&key) {
            let worker = ActorWorker::spawn(self.clone(), key.clone(), bundle.clone())
                .map_err(|error| error.to_string())?;
            workers.insert(key.clone(), worker);
        }
        workers[&key].submit(invocation)
    }


    pub(crate) fn resolve_actor(
        &self,
        app: &str,
        actor_type: &str,
        key: &str,
    ) -> WorkerResult<Option<String>> {
        // The runtime-wide table scopes type names by app without changing the public type.
        let scoped_type =
            serde_json::to_string(&(app, actor_type)).map_err(|error| error.to_string())?;
        self.db()
            .resolve_name(&scoped_type, key)
            .map_err(|error| error.to_string())
    }

    pub(crate) async fn spawn_actor(
        self: &Arc<Self>,
        app: &str,
        actor_type: &str,
        id: &str,
        input: &[u8],
        key: &str,
        parent: &str,
    ) -> WorkerResult<()> {
        let actor_key = (app.to_owned(), actor_type.to_owned(), id.to_owned());
        let bundle = self.apps.get(app).ok_or("unknown app")?;
        self.db()
            .register_actor(
                app,
                actor_type,
                id,
                input,
                if key.is_empty() { Some(parent) } else { None },
            )
            .map_err(|error| error.to_string())?;
        let response = {
            let mut workers = self.workers.lock().await;
            if !workers.contains_key(&actor_key) {
                let worker = ActorWorker::spawn(self.clone(), actor_key.clone(), bundle.clone())
                    .map_err(|error| error.to_string())?;
                workers.insert(actor_key.clone(), worker);
            }
            workers[&actor_key].construct()?
        };
        response
            .await
            .map_err(|_| "actor worker dropped its constructor response".to_owned())??;
        if !key.is_empty() {
            let scoped_type =
                serde_json::to_string(&(app, actor_type)).map_err(|error| error.to_string())?;
            self.db()
                .bind_name(&scoped_type, key, id)
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    pub(crate) fn read_actor(
        &self,
        app: &str,
        actor_type: &str,
        id: &str,
    ) -> WorkerResult<Vec<u8>> {
        self.check_actor(app, actor_type, id)?;
        let path = store_path(
            &self.active_dir(),
            &(app.to_owned(), actor_type.to_owned(), id.to_owned()),
        );
        if !path.is_file() {
            return Err("unknown actor".to_owned());
        }
        let stored = Store::open(&path)
            .and_then(|store| store.load())
            .map_err(|error| error.to_string())?
            .ok_or("unknown actor")?;
        let mut bytes = stored.version.to_le_bytes().to_vec();
        bytes.extend_from_slice(&stored.snapshot);
        Ok(bytes)
    }

    fn check_actor(&self, app: &str, actor_type: &str, id: &str) -> WorkerResult<()> {
        if matches!(
            self.db()
                .actor_input(app, actor_type, id)
                .map_err(|error| error.to_string())?,
            Some((_, false))
        ) {
            return Err("actor was discarded".to_owned());
        }
        Ok(())
    }

    pub(crate) async fn call_actor(
        self: &Arc<Self>,
        caller: &ActorKey,
        parent: &str,
        seq: u64,
        actor_type: &str,
        id: &str,
        action: &str,
        args: &[u8],
    ) -> WorkerResult<Vec<u8>> {
        let mut chain = self.db().chain(parent).map_err(|error| error.to_string())?;
        // A root (a worker, not an actor) has no place in the chain.
        if !caller.1.is_empty() {
            chain.push((caller.1.clone(), caller.2.clone()));
        }
        if chain
            .iter()
            .any(|target| target == &(actor_type.to_owned(), id.to_owned()))
        {
            return serde_json::to_vec(&json!({"ok":false,"error":{"name":"ActorReentrancyError","message":"actor is already in the call chain"}})).map_err(|error|error.to_string());
        }
        self.check_actor(&caller.0, actor_type, id)?;
        if !store_path(
            &self.active_dir(),
            &(caller.0.clone(), actor_type.to_owned(), id.to_owned()),
        )
        .is_file()
        {
            return Err("unknown actor".to_owned());
        }
        let key = format!("actor/{parent}/{seq}");
        let (invocation, new) = self
            .create(
                &caller.0,
                actor_type,
                id,
                action,
                &json!({"__katsudouSerializedArgs":args}),
                Some(key),
            )
            .map_err(|error| error.to_string())?;
        self.db()
            .set_chain(&invocation.id, &chain)
            .map_err(|error| error.to_string())?;
        let response = if new {
            self.run(invocation).await
        } else {
            self.await_finished(&invocation.id).await
        };
        // Reply envelopes use UTF-8 JSON; successful values are V8 bytes encoded as a byte array.
        serde_json::to_vec(&if response.0.is_success() {
            json!({"ok":true,"value":response.1.0})
        } else {
            let failure = &response.1.0;
            let message = failure.get("message").and_then(Value::as_str)
                .unwrap_or("Actor action failed");
            let name = failure.get("name").and_then(Value::as_str)
                .unwrap_or("ActorActionError");
            json!({"ok":false,"error":{"name":name,"message":message}})
        })
        .map_err(|error| error.to_string())
    }

    /// A days root transaction (a worker request) stages a detached send under its own id and app.
    pub(crate) fn stage_root_detached(
        &self,
        root: &str,
        seq: u64,
        target: (&str, &str, &str),
        args: &[u8],
        due_ms: f64,
        after_ms: Option<f64>,
        app: &str,
    ) -> Result<(), String> {
        self.db()
            .stage_detached(root, seq, target.0, target.1, target.2, args, due_ms, after_ms, app)
            .map_err(|error| error.to_string())
    }

    /// The root transaction ended: its staged sends become ready, or die with it.
    pub(crate) fn finish_root(&self, root: &str, ok: bool) {
        if let Err(error) = self.db().finish_root(root, ok) {
            eprintln!("finish root failed: {error}");
        }
        self.wake_detached();
    }

    pub(crate) fn wake_detached(&self) {
        self.detached_wake.notify_one();
    }

    fn start_detached(self: &Arc<Self>) {
        if self.scheduler_started.swap(true, Ordering::Relaxed) {
            return;
        }
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                let Some(host) = weak.upgrade() else {
                    return;
                };
                let _gate = host.storage_gate.read().await;
                let rows = host.db().ready_detached();
                match rows {
                    Err(error) => eprintln!("detached scan failed: {error}"),
                    Ok(rows) => {
                        for row in rows {
                            if row.due > now_ms() as f64 {
                                continue;
                            }
                            let key = format!("detached/{}/{}", row.sender, row.seq);
                            let created = host.create(
                                &row.app,
                                &row.actor_type,
                                &row.id,
                                &row.action,
                                &json!({"__katsudouSerializedArgs":row.args}),
                                Some(key),
                            );
                            match created {
                                Ok((invocation, new)) => {
                                    if new {
                                        host.run(invocation).await;
                                    } else {
                                        host.await_finished(&invocation.id).await;
                                    }
                                    if let Err(error) =
                                        host.db().finish_detached(&row.sender, row.seq)
                                    {
                                        eprintln!("detached {}: {error}", row.sender);
                                    }
                                }
                                Err(error) => {
                                    eprintln!("detached {} enqueue failed: {error}", row.sender)
                                }
                            }
                        }
                    }
                }
                drop(_gate);
                // A weak owner lets the scheduler stop when its host is dropped.
                let notified = host.detached_wake.notified();
                tokio::select! { _ = notified => {}, _ = tokio::time::sleep(Duration::from_millis(25)) => {} }
                drop(host);
            }
        });
    }

    /// Live actor isolates, for GET /_debug/actors.
    pub(crate) async fn live_actors(&self) -> Value {
        let workers = self.workers.lock().await;
        let mut actors: Vec<Value> = workers
            .iter()
            .map(|((app, actor_type, id), worker)| {
                json!({
                    "app": app,
                    "actorType": actor_type,
                    "id": id,
                    "version": worker.version.load(Ordering::Relaxed),
                })
            })
            .collect();
        actors.sort_by_key(|actor| actor.to_string());
        Value::Array(actors)
    }

    pub(crate) fn invocation(&self, id: &str) -> Result<Option<Invocation>, AnyError> {
        self.db().get(id)
    }

    pub(crate) fn invocation_by_key(&self, key: &str) -> Result<Option<Invocation>, AnyError> {
        self.db().by_idempotency_key(key)
    }

    /// Waits for an invocation another request (or startup recovery) is running.
    async fn await_finished(&self, id: &str) -> JsonResponse {
        loop {
            match self.invocation(id) {
                Ok(Some(invocation)) if invocation.status != "pending" => {
                    let (status, body) = stored_response(&invocation);
                    return (status, Json(body), Some(invocation.id));
                }
                Ok(Some(_)) => tokio::time::sleep(Duration::from_millis(50)).await,
                Ok(None) => {
                    return error(StatusCode::NOT_FOUND, json!({ "error": "unknown invocation", "id": id }));
                }
                Err(failure) => {
                    return error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        json!({ "error": "intent.db read failed", "message": failure.to_string() }),
                    );
                }
            }
        }
    }

    async fn run(self: &Arc<Self>, invocation: Invocation) -> JsonResponse {
        let id = invocation.id.clone();
        let receiver = match self.submit(invocation).await {
            Ok(receiver) => receiver,
            Err(failure) => {
                // Never reached a worker: close the row so a duplicate key does not wait on it.
                if let Err(error) = self.fail_pending(&id, &failure) {
                    eprintln!("invocation {id}: cannot record failure: {error}");
                }
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": "actor worker creation failed", "message": failure })),
                    Some(id),
                );
            }
        };
        match receiver.await {
            Ok(finished) => (StatusCode::from_u16(finished.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), Json(finished.body), Some(id)),
            Err(_) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "actor action failed", "message": "actor worker dropped its response" })),
                Some(id),
            ),
        }
    }

    /// Creates the invocation row; an Idempotency-Key that already exists yields the earlier one.
    fn create(
        &self,
        app: &str,
        actor_type: &str,
        actor_id: &str,
        action: &str,
        args: &Value,
        idempotency_key: Option<String>,
    ) -> Result<(Invocation, bool), AnyError> {
        let mut id = [0u8; 16];
        let mut seed = [0u8; 32];
        os_random(&mut id);
        os_random(&mut seed);
        let invocation = Invocation {
            id: hex(&id),
            app: app.to_owned(),
            actor_type: actor_type.to_owned(),
            actor_id: actor_id.to_owned(),
            action: action.to_owned(),
            args: args.to_string(),
            digest: self.digests.get(app).cloned().unwrap_or_default(),
            runtime_version: env!("CARGO_PKG_VERSION").to_owned(),
            seed: Some(seed.to_vec()),
            status: "pending".to_owned(),
            failure_reason: None,
            recovery_count: 0,
            idempotency_key,
            response_status: None,
            response_body: None,
            created_ms: now_ms(),
            finished_ms: None,
        };
        match self.db().create(&invocation)? {
            Created::New => Ok((invocation, true)),
            Created::Existing(existing) => Ok((*existing, false)),
        }
    }

    pub(crate) async fn route(
        self: &Arc<Self>,
        app_id: &str,
        actor_type: &str,
        actor_id: &str,
        action: &str,
        body: &[u8],
        idempotency_key: Option<String>,
    ) -> JsonResponse {
        self.start_detached();
        let Some(bundle) = self.apps.get(app_id) else {
            return error(StatusCode::NOT_FOUND, json!({ "error": "unknown app", "appId": app_id }));
        };
        if let Some(key) = &idempotency_key {
            match self.invocation_by_key(key) {
                Ok(Some(existing)) => return self.await_finished(&existing.id).await,
                Ok(None) => {}
                Err(failure) => {
                    return error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        json!({ "error": "intent.db read failed", "message": failure.to_string() }),
                    );
                }
            }
        }

        let args: Value = match serde_json::from_slice(body) {
            Ok(Value::Array(args)) => Value::Array(args),
            Ok(_) => {
                return error(StatusCode::BAD_REQUEST, json!({ "error": "request body must be a JSON array" }));
            }
            Err(failure) => {
                return error(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "invalid JSON", "message": failure.to_string() }),
                );
            }
        };

        let describe_worker = match self.describe_worker_for(app_id, bundle).await {
            Ok(worker) => worker,
            Err(failure) => {
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({ "error": "describe worker creation failed", "message": failure }),
                );
            }
        };

        match describe_worker.describe(actor_type, action).await {
            Ok(Some(segment)) if segment == "actorType" => {
                return error(
                    StatusCode::NOT_FOUND,
                    json!({ "error": "unknown actor type", "actorType": actor_type }),
                );
            }
            Ok(Some(segment)) if segment == "action" => {
                return error(StatusCode::NOT_FOUND, json!({ "error": "unknown action", "action": action }));
            }
            Ok(Some(segment)) => {
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({ "error": "unknown failed segment", "segment": segment }),
                );
            }
            Err(failure) => {
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({ "error": "bundle inspection failed", "message": failure.to_string() }),
                );
            }
            Ok(None) => {}
        }

        match self.create(app_id, actor_type, actor_id, action, &args, idempotency_key) {
            Ok((invocation, true)) => self.run(invocation).await,
            Ok((existing, false)) => self.await_finished(&existing.id).await,
            Err(failure) => error(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "error": "cannot create invocation", "message": failure.to_string() }),
            ),
        }
    }

    /// Starts a fresh invocation with the same action and args as a finished one.
    pub(crate) async fn retry(self: &Arc<Self>, id: &str) -> JsonResponse {
        let old = match self.invocation(id) {
            Ok(Some(old)) => old,
            Ok(None) => return error(StatusCode::NOT_FOUND, json!({ "error": "unknown invocation", "id": id })),
            Err(failure) => {
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!({ "error": "intent.db read failed", "message": failure.to_string() }),
                );
            }
        };
        if old.status == "pending" {
            return error(StatusCode::CONFLICT, json!({ "error": "invocation is still pending", "id": id }));
        }
        let args: Value = serde_json::from_str(&old.args).unwrap_or(Value::Null);
        match self.create(&old.app, &old.actor_type, &old.actor_id, &old.action, &args, None) {
            Ok((invocation, _)) => self.run(invocation).await,
            Err(failure) => error(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "error": "cannot create invocation", "message": failure.to_string() }),
            ),
        }
    }

    fn fail_pending(&self, id: &str, reason: &str) -> Result<(), AnyError> {
        let body = json!({ "error": "actor action failed", "message": reason }).to_string();
        self.db().finish(id, "failed", Some(reason), Some((500, &body)))
    }

    /// Startup: closes the gap between an actor commit and its status update, fails what cannot
    /// resume, and queues the rest on their actors in creation order before any request is served.
    pub(crate) async fn recover(self: &Arc<Self>) -> Result<(), AnyError> {
        let _ready = self.db().ready_detached()?;
        self.start_detached();
        let pending = self.db().pending()?;
        for invocation in pending {
            // A child the killed host left running must not outlive the invocation that spawned it, whatever
            // happens to the invocation next.
            crate::process::kill_orphans(&self.db(), &invocation.id);
            if !self.apps.contains_key(&invocation.app) {
                self.fail_pending(&invocation.id, "unknown app")?;
                continue;
            }
            if invocation.response_status.is_some() {
                let key = (invocation.app.clone(), invocation.actor_type.clone(), invocation.actor_id.clone());
                let stored = Store::open(&store_path(&self.active_dir(), &key))?.load()?;
                if stored.and_then(|stored| stored.last_invocation_id).as_deref() == Some(invocation.id.as_str()) {
                    self.db().finish(&invocation.id, "completed", None, None)?;
                    continue;
                }
            }
            if invocation.recovery_count >= 3 {
                self.fail_pending(&invocation.id, "crash recovery limit")?;
                continue;
            }
            self.db().set_recovery_count(&invocation.id, invocation.recovery_count + 1)?;
            // The worker finishes the invocation in intent.db; nobody waits on its reply.
            if let Err(failure) = self.submit(invocation.clone()).await {
                eprintln!("cannot resume invocation {}: {failure}", invocation.id);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "current_thread")]
    async fn invalid_routes_do_not_create_actor_workers() {
        let bundle = r#"
            globalThis.__katsudouDescribe = (actorType, action) => {
                if (actorType !== "Counter") return "actorType";
                if (action !== "go") return "action";
            };
        "#;
        let dir = std::env::temp_dir().join(format!("katsudou-host-test-{}", std::process::id()));
        let host = Arc::new(
            Host::new(
                HashMap::from([("demo".to_owned(), bundle.to_owned())]),
                dir.clone(),
                Duration::from_secs(30),
            )
            .unwrap(),
        );

        for index in 0..20 {
            let actor_id = format!("x{index}");
            let response = host.route("demo", "Missing", &actor_id, "go", b"[]", None).await;
            assert_eq!(response.0, StatusCode::NOT_FOUND);

            let response = host
                .route("demo", "Counter", &actor_id, "missing", b"[]", None)
                .await;
            assert_eq!(response.0, StatusCode::NOT_FOUND);
        }

        assert_eq!(host.workers.lock().await.len(), 0);
        assert_eq!(host.describe_workers.lock().await.len(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    // Guards: when the worker cannot take the invocation, the row must end terminal, so a retry with the same
    // idempotency key answers instead of polling a pending row forever.
    #[tokio::test(flavor = "current_thread")]
    async fn failed_submission_leaves_no_pending_row() {
        let dir = std::env::temp_dir().join(format!("katsudou-host-failed-submission-{}", std::process::id()));
        let host = Arc::new(Host::new(HashMap::new(), dir.clone(), Duration::from_secs(30)).unwrap());
        let (invocation, _) = host
            .create("ghost", "Counter", "a", "go", &json!([]), Some("key-1".to_owned()))
            .unwrap();
        let id = invocation.id.clone();
        let response = host.run(invocation).await;
        assert_eq!(response.0, StatusCode::INTERNAL_SERVER_ERROR);
        let stored = host.invocation(&id).unwrap().unwrap();
        assert_ne!(stored.status, "pending");
        let again = tokio::time::timeout(Duration::from_secs(2), host.await_finished(&id)).await;
        assert!(again.is_ok(), "duplicate polls a pending row forever");
        let _ = std::fs::remove_dir_all(dir);
    }
}

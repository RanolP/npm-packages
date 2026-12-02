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
    pub(crate) apps: HashMap<String, String>,
    /// sha256 of each app's bundle; every invocation pins its app's digest.
    pub(crate) digests: HashMap<String, String>,
    pub(crate) data_dir: PathBuf,
    /// An actor isolate with no request for this long is dropped.
    pub(crate) idle: Duration,
    pub(crate) describe_workers: Mutex<HashMap<String, DescribeWorker>>,
    pub(crate) workers: Mutex<HashMap<ActorKey, ActorWorker>>,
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
            apps,
            digests,
            data_dir,
            idle,
            describe_workers: Mutex::new(HashMap::new()),
            workers: Mutex::new(HashMap::new()),
            intent: StdMutex::new(intent),
            env: HashMap::new(),
            modules: HashMap::new(),
            path_allow: Vec::new(),
            web: HashMap::new(),
        })
    }

    pub(crate) fn intent_path(&self) -> PathBuf {
        self.data_dir.join("intent.db")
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
                let stored = Store::open(&store_path(&self.data_dir, &key))?.load()?;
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

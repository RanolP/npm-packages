use crate::AnyError;
use crate::external::External;
use crate::host::Host;
use crate::intent::{IntentDb, Invocation};
use crate::isolate::{Isolate, Outcome};
use crate::journal::{hash_parts, hex};
use crate::store::{Store, file_safe};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::rc::Rc;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use tokio::sync::{mpsc, oneshot};

type WorkerResult<T> = Result<T, String>;

pub(crate) type ActorKey = (String, String, String);

/// What the caller answers with: the invocation's stored response.
pub(crate) struct Finished {
    pub(crate) status: u16,
    pub(crate) body: Value,
}

pub(crate) enum ActorCommand {
    Construct { reply: oneshot::Sender<WorkerResult<()>> },
    Invoke { invocation: Invocation, reply: oneshot::Sender<Finished> },
    /// Closes the worker's storage handles and ends its thread; acknowledged once they are closed.
    Unload { reply: oneshot::Sender<()> },
}

/// Invocations submitted to a worker and not yet answered; a storage swap waits for zero.
pub(crate) static RUNNING: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

#[derive(Clone)]
pub(crate) struct ActorWorker {
    sender: mpsc::UnboundedSender<ActorCommand>,
    /// Last committed version; 0 until the isolate has loaded.
    pub(crate) version: Arc<AtomicU64>,
}

pub(crate) fn store_path(data_dir: &std::path::Path, key: &ActorKey) -> PathBuf {
    data_dir
        .join(file_safe(&key.0))
        .join(file_safe(&key.1))
        .join(format!("{}.db", file_safe(&key.2)))
}

impl ActorWorker {
    /// One OS thread per actor isolate: a V8 isolate is bound to its thread, and a thread that
    /// blocks in SQLite or JS stalls only its own actor.
    pub(crate) fn spawn(host: Arc<Host>, key: ActorKey, bundle: String) -> Result<Self, AnyError> {
        let (sender, receiver) = mpsc::unbounded_channel();
        let version = Arc::new(AtomicU64::new(0));
        let thread_name = format!("katsudou-{}-{}", key.1, key.2);
        let worker_version = version.clone();
        thread::Builder::new().name(thread_name).spawn(move || {
            let runtime = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime,
                Err(error) => {
                    eprintln!("actor worker runtime error: {error}");
                    host.workers.blocking_lock().remove(&key);
                    return;
                }
            };
            runtime.block_on(run_actor_worker(host, key, bundle, worker_version, receiver));
        })?;
        Ok(Self { sender, version })
    }

    /// Enqueues without awaiting. The host calls this while holding its worker map lock, which is
    /// what keeps a command from landing on a worker that is unloading for idleness.
    pub(crate) fn submit(&self, invocation: Invocation) -> WorkerResult<oneshot::Receiver<Finished>> {
        let (reply, response) = oneshot::channel();
        RUNNING.fetch_add(1, Ordering::SeqCst);
        if self.sender.send(ActorCommand::Invoke { invocation, reply }).is_err() {
            RUNNING.fetch_sub(1, Ordering::SeqCst);
            return Err("actor worker stopped".to_owned());
        }
        Ok(response)
    }

    pub(crate) fn unload(&self) -> Option<oneshot::Receiver<()>> {
        let (reply, response) = oneshot::channel();
        self.sender.send(ActorCommand::Unload { reply }).ok()?;
        Some(response)
    }

    pub(crate) fn construct(&self) -> WorkerResult<oneshot::Receiver<WorkerResult<()>>> {
        let (reply, response) = oneshot::channel();
        self.sender
            .send(ActorCommand::Construct { reply })
            .map_err(|_| "actor worker stopped".to_owned())?;
        Ok(response)
    }
}

struct Live {
    isolate: Isolate,
    store: Store,
    committed: Vec<u8>,
    version: u64,
    binding: crate::invocation::ActorBinding,
}

impl Live {
    async fn open(host: Arc<Host>, bundle: &str, key: &ActorKey, path: &std::path::Path, env: HashMap<String, String>, external: External) -> Result<Self, AnyError> {
        let store = Store::open(path)?;
        let stored = store.load()?;
        let (version, committed) = match &stored {
            Some(stored) => (stored.version, stored.snapshot.clone()),
            None => (0, Vec::new()),
        };
        let binding = crate::invocation::ActorBinding::new(host.clone(),key.clone(),store.clone(),version,committed.clone());
        let mut isolate = Isolate::load_actor(bundle, store.connection(), env, external, binding.clone()).await?;
        if let Some((input,alive)) = IntentDb::open(&host.intent_path())?.actor_input(&key.0,&key.1,&key.2)? {
            if !alive { return Err("actor was discarded".into()); }
            isolate.set_actor_input(&input)?;
        }
        isolate.create(&key.1, &key.2, stored.map(|stored| stored.snapshot))?;
        Ok(Self {
            isolate,
            store,
            committed,
            version,
            binding,
        })
    }

    /// Discards the action's file writes; called before the isolate is dropped on a failure, so no
    /// hot journal outlives the action.
    fn rollback(&mut self) {
        self.store.rollback(&self.isolate.overlay());
    }
}

pub(crate) fn bundle_digest(bundle: &str) -> String {
    hex(&sha2::Sha256::digest(bundle.as_bytes()))
}

use sha2::Digest;

async fn run_actor_worker(
    host: Arc<Host>,
    key: ActorKey,
    bundle: String,
    version: Arc<AtomicU64>,
    mut receiver: mpsc::UnboundedReceiver<ActorCommand>,
) {
    let path = store_path(&host.active_dir(), &key);
    let db = match IntentDb::open(&host.intent_path()) {
        Ok(db) => Rc::new(db),
        Err(error) => {
            eprintln!("actor worker cannot open intent.db: {error}");
            // Closing first makes later submits fail instead of queueing work nobody runs; the
            // queued commands are settled so no waiter or running count is left behind.
            receiver.close();
            while let Ok(command) = receiver.try_recv() {
                match command {
                    ActorCommand::Invoke { .. } => {
                        RUNNING.fetch_sub(1, Ordering::SeqCst);
                    }
                    ActorCommand::Unload { reply } => {
                        let _ = reply.send(());
                    }
                    ActorCommand::Construct { .. } => {}
                }
            }
            host.workers.lock().await.remove(&key);
            return;
        }
    };
    let digest = bundle_digest(&bundle);
    let env = host.env.get(&key.0).cloned().unwrap_or_default();
    // Scratch is a sibling of the actor db and is not durable state: it is recreated empty if lost.
    let scratch = path.with_extension("scratch");
    if let Err(error) = std::fs::create_dir_all(&scratch) {
        eprintln!("actor worker cannot create scratch dir {}: {error}", scratch.display());
    }
    let external = External::new(host.modules.get(&key.0).map(PathBuf::as_path), &host.path_allow, Some(scratch));
    let mut live: Option<Live> = None;
    loop {
        let command = match tokio::time::timeout(host.idle, receiver.recv()).await {
            Ok(Some(command)) => command,
            Ok(None) => return,
            Err(_) => {
                // A storage swap holds the map lock while it waits for this worker to acknowledge
                // an unload, so the lock is raced against the queue instead of awaited alone.
                tokio::select! {
                    command = receiver.recv() => match command {
                        Some(command) => command,
                        None => return,
                    },
                    mut workers = host.workers.lock() => match receiver.try_recv() {
                        Ok(command) => command,
                        Err(_) => {
                            // Drop the isolate before leaving the registry so a listing never shows a
                            // missing actor whose isolate is still alive.
                            drop(live.take());
                            workers.remove(&key);
                            return;
                        }
                    },
                }
            }
        };
        match command {
            ActorCommand::Construct { reply } => {
                let result = async {
                    if Store::open(&path)?.load()?.is_none() {
                        let mut opened = Live::open(host.clone(), &bundle, &key, &path, env.clone(), external.clone()).await?;
                        let snapshot = opened.isolate.capture()?;
                        opened.store.commit(&opened.isolate.overlay(), 0, &snapshot, "")?;
                    }
                    Ok::<(), AnyError>(())
                }.await.map_err(|error| error.to_string());
                let _ = reply.send(result);
            }
            ActorCommand::Invoke { invocation, reply } => {
                let finished = execute(host.clone(), &mut live, &db, &bundle, &digest, &key, &path, &version, invocation, &env, &external).await;
                RUNNING.fetch_sub(1, Ordering::SeqCst);
                let _ = reply.send(finished);
            }
            ActorCommand::Unload { reply } => {
                // Dropping the isolate and the connection closes every SQLite handle this thread
                // holds. The map is not touched: the caller holds its lock and clears it.
                drop(live.take());
                drop(db);
                let _ = reply.send(());
                return;
            }
        }
    }
}

fn failed_response(reason: &str) -> Finished {
    Finished {
        status: 500,
        body: json!({ "error": "actor action failed", "message": reason }),
    }
}

fn fail(db: &IntentDb, id: &str, reason: &str, name: Option<&str>) -> Finished {
    let mut finished = failed_response(reason);
    if let Some(name) = name {
        finished.body["name"] = json!(name);
    }
    if let Err(error) = db.finish(id, "failed", Some(reason), Some((finished.status, &finished.body.to_string()))) {
        eprintln!("invocation {id}: cannot record failure: {error}");
    }
    finished
}

/// One invocation: replays its journal, goes live past it, then flushes the response, commits
/// @state with this invocation's id, and only then marks it completed.
#[allow(clippy::too_many_arguments)]
async fn execute(
    host: Arc<Host>,
    live: &mut Option<Live>,
    db: &Rc<IntentDb>,
    bundle: &str,
    digest: &str,
    key: &ActorKey,
    path: &std::path::Path,
    version: &AtomicU64,
    invocation: Invocation,
    env: &HashMap<String, String>,
    external: &External,
) -> Finished {
    let id = invocation.id.clone();
    if invocation.digest != digest {
        return fail(db, &id, "bundle digest mismatch", None);
    }
    let Some(seed) = invocation.seed.as_deref().and_then(|seed| <[u8; 32]>::try_from(seed).ok()) else {
        return fail(db, &id, "invocation has no seed", None);
    };
    let args: Value = serde_json::from_str(&invocation.args).unwrap_or(Value::Null);
    let recorded = match db.load_journal(&id) {
        Ok(recorded) => recorded,
        Err(error) => return fail(db, &id, &format!("cannot read journal: {error}"), None),
    };
    if live.is_none() {
        match Live::open(host, bundle, key, path, env.clone(), external.clone()).await {
            Ok(opened) => {
                version.store(opened.version, Ordering::Relaxed);
                *live = Some(opened);
            }
            Err(error) => return fail(db, &id, &error.to_string(), None),
        }
    }
    let Some(loaded) = live.as_mut() else {
        return fail(db, &id, "actor isolate missing", None);
    };
    let initial_state = match loaded.isolate.capture() {
        Ok(snapshot) => snapshot,
        Err(error) => return fail(db, &id, &error.to_string(), None),
    };
    let start_version = loaded.version;
    let result = loaded
        .isolate
        .invoke(&invocation.action, &args, db.clone(), id.clone(), seed, recorded)
        .await;
    {
        let segment = loaded.binding.segment.borrow();
        loaded.version = segment.version;
        loaded.committed = segment.snapshot.clone();
    }
    match result.outcome {
        Outcome::Completed(value) => match complete(loaded, db, &id, value.clone(), &result.buffered) {
            Ok(()) => {
                version.store(loaded.version, Ordering::Relaxed);
                // Every invocation runs in a fresh isolate built from committed state.
                *live = None;
                Finished { status: 200, body: value }
            }
            Err(error) => {
                loaded.rollback();
                if loaded.version > start_version {
                    if let Err(error) = loaded.store.commit(&loaded.isolate.overlay(),loaded.version + 1,&initial_state,"") {
                        return fail(db, &id, &format!("action rollback failed: {error}"), None);
                    }
                    version.store(loaded.version + 1,Ordering::Relaxed);
                }
                *live = None;
                fail(db, &id, &error.to_string(), None)
            }
        },
        Outcome::Failed(reason, name) => {
            // The isolate may hold uncommitted @state; the next request rebuilds it from the store.
            loaded.rollback();
            if loaded.version > start_version {
                if let Err(error) = loaded.store.commit(&loaded.isolate.overlay(),loaded.version + 1,&initial_state,"") {
                    return fail(db, &id, &format!("action rollback failed: {error}"), None);
                }
                version.store(loaded.version + 1,Ordering::Relaxed);
            }
            *live = None;
            fail(db, &id, &reason, name.as_deref())
        }
    }
}

fn complete(
    loaded: &mut Live,
    db: &IntentDb,
    id: &str,
    value: Value,
    buffered: &[crate::journal::Entry],
) -> Result<(), AnyError> {
    let snapshot = loaded.isolate.capture()?;
    // Durable response first: once the actor db commits, a crash before the status update is
    // recovered from last_invocation_id and this stored response.
    db.append(id, buffered, Some((200, &value.to_string())), true)?;
    let overlay = loaded.isolate.overlay();
    // The commit also finishes the overlay transaction, so a touched overlay commits even when @state is unchanged.
    let touched = overlay.borrow().touched();
    if snapshot != loaded.committed || touched {
        loaded.store.commit(&overlay, loaded.version + 1, &snapshot, id)?;
        loaded.version += 1;
        loaded.committed = snapshot;
    }
    // State is committed: a failed status write must not turn into a 500 that invites a second
    // apply. The row stays pending with its response, and startup reconciles it via last_invocation_id.
    if let Err(error) = db.finish(id, "completed", None, None) {
        eprintln!("invocation {id}: committed but status not recorded: {error}");
    }
    Ok(())
}

#[allow(dead_code)]
fn unused_hash() -> String {
    hash_parts(&[])
}

use crate::intent::{IntentDb, now_ms};
use crate::journal::{Entry, Journal, Step, hash_parts};
use crate::process::{ProcDone, ProcState};
use deno_core::{OpState, extension, op2};
use deno_error::JsErrorBox;
use http_body_util::{BodyExt, Full};
use hyper::body::Bytes;
use hyper_rustls::HttpsConnector;
use hyper_util::client::legacy::Client as LegacyClient;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::TokioExecutor;
use rand_chacha::ChaCha20Rng;
use rand_chacha::rand_core::{RngCore, SeedableRng};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::rc::Rc;
use std::time::Duration;
use tokio::sync::mpsc;

pub(crate) type Client = LegacyClient<HttpsConnector<HttpConnector>, Full<Bytes>>;

pub(crate) fn new_client() -> Client {
    let connector = hyper_rustls::HttpsConnectorBuilder::new()
        .with_webpki_roots()
        .https_or_http()
        .enable_http1()
        .build();
    LegacyClient::builder(TokioExecutor::new()).build(connector)
}

pub(crate) fn os_random(buffer: &mut [u8]) {
    std::fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(buffer))
        .expect("read /dev/urandom");
}

struct Timer {
    deadline_ms: i64,
    /// Repeat period for setInterval.
    interval: Option<u64>,
}

enum FetchState {
    /// The journal holds this fetch's result; it is delivered from there, never re-sent.
    Recorded,
    InFlight,
}

pub(crate) enum Done {
    Fetch(FetchDone),
    Proc(ProcDone),
}

pub(crate) struct FetchDone {
    id: u64,
    outcome: Result<FetchResponse, String>,
}

struct FetchResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

/// State of the running invocation. Ops reach it through the shared slot; it is `None` between actions.
pub(crate) struct Ctx {
    db: Rc<IntentDb>,
    id: String,
    pub(crate) journal: Journal,
    rng: ChaCha20Rng,
    seed: [u8;32],
    timers: BTreeMap<u64, Timer>,
    fetches: HashMap<u64, FetchState>,
    bodies: HashMap<u64, Vec<u8>>,
    pub(crate) sender: mpsc::UnboundedSender<Done>,
    pub(crate) procs: HashMap<u64, ProcState>,
    client: Client,
    failure: Option<String>,
    /// Depth of native callbacks currently running; journaled ops are refused inside them.
    native_depth: u32,
    pub(crate) tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl Drop for Ctx {
    fn drop(&mut self) {
        // A process still running when the invocation ends (failure, restart) must not outlive it.
        self.kill_running();
        for task in &self.tasks {
            task.abort();
        }
    }
}

pub(crate) type Shared = Rc<RefCell<Option<Ctx>>>;

pub(crate) enum NativeStep {
    /// The journal holds this call's result; native code does not run.
    Replayed { result: String, blob: Vec<u8> },
    /// Run the native callback; `intent` is the journal seq of the intent (0: outside an action, not journaled).
    Live { intent: u64 },
}

/// Starts one JS->native call as an external op (see napi/call.rs).
pub(crate) fn native_begin(host: &Shared, name: &str, hash: String, dead: bool) -> Result<NativeStep, String> {
    let mut guard = host.borrow_mut();
    let Some(ctx) = guard.as_mut() else { return Ok(NativeStep::Live { intent: 0 }) };
    if ctx.native_depth > 0 {
        return Ok(NativeStep::Live { intent: 0 });
    }
    let result = ctx.native_begin(name, hash, dead);
    if let Err(message) = &result {
        ctx.failure.get_or_insert_with(|| message.clone());
    }
    result
}

pub(crate) fn native_end(host: &Shared, intent: u64, result: String, blob: Vec<u8>) -> Result<(), String> {
    if intent == 0 {
        return Ok(());
    }
    let mut guard = host.borrow_mut();
    let Some(ctx) = guard.as_mut() else { return Ok(()) };
    ctx.journal.append("napi_result", intent.to_string(), Some(result), blob);
    let result = ctx.flush(true);
    if let Err(message) = &result {
        ctx.failure.get_or_insert_with(|| message.clone());
    }
    result
}

pub(crate) fn native_enter(host: &Shared) {
    if let Some(ctx) = host.borrow_mut().as_mut() {
        ctx.native_depth += 1;
    }
}

pub(crate) fn native_leave(host: &Shared) {
    if let Some(ctx) = host.borrow_mut().as_mut() {
        ctx.native_depth = ctx.native_depth.saturating_sub(1);
    }
}

fn live_clock(kind: &str) -> f64 {
    if kind == "perf" {
        static ORIGIN: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
        ORIGIN.get_or_init(std::time::Instant::now).elapsed().as_secs_f64() * 1000.0
    } else {
        now_ms() as f64
    }
}

fn has_idempotency_key(headers: &[(String, String)]) -> bool {
    headers.iter().any(|(name, _)| name.eq_ignore_ascii_case("idempotency-key"))
}

impl Ctx {
    pub(crate) fn flush(&mut self, durable: bool) -> Result<(), String> {
        let entries = self.journal.take_buffer();
        self.db.append(&self.id, &entries, None, durable).map_err(|error| error.to_string())
    }

    fn clock(&mut self, kind: &str) -> Result<f64, String> {
        let hash = hash_parts(&[kind.as_bytes()]);
        match self.journal.begin("clock", &hash)? {
            Step::Replayed(entry) => entry
                .result
                .and_then(|text| text.parse().ok())
                .ok_or_else(|| format!("journal entry {} has no clock value", entry.seq)),
            Step::Live => {
                let value = live_clock(kind);
                self.journal.append("clock", hash, Some(value.to_string()), Vec::new());
                Ok(value)
            }
        }
    }

    fn native_begin(&mut self, name: &str, hash: String, dead: bool) -> Result<NativeStep, String> {
        match self.journal.begin("napi_call", &hash)? {
            Step::Replayed(entry) => match self.journal.begin("napi_result", &entry.seq.to_string())? {
                Step::Replayed(result) => Ok(NativeStep::Replayed { result: result.result.unwrap_or_default(), blob: result.blob }),
                Step::Live => Err(format!("interrupted non-idempotent op napi:{name} at seq {}", entry.seq)),
            },
            Step::Live => {
                // Replay has caught up: native code would run now, and it cannot use an object replay stood in for.
                if dead {
                    return Err("native handle from replay used after resume".to_owned());
                }
                let intent = self.journal.append("napi_call", hash, Some(name.to_owned()), Vec::new());
                self.flush(true)?;
                Ok(NativeStep::Live { intent })
            }
        }
    }

    fn timer_set(&mut self, delay: u64, interval: bool) -> Result<u64, String> {
        let hash = hash_parts(&[delay.to_string().as_bytes(), &[interval as u8]]);
        let (id, deadline_ms) = match self.journal.begin("timer_set", &hash)? {
            Step::Replayed(entry) => {
                let deadline = entry
                    .result
                    .and_then(|text| text.parse().ok())
                    .ok_or_else(|| format!("journal entry {} has no deadline", entry.seq))?;
                (entry.seq, deadline)
            }
            Step::Live => {
                let deadline = now_ms() + delay as i64;
                let id = self.journal.append("timer_set", hash, Some(deadline.to_string()), Vec::new());
                (id, deadline)
            }
        };
        self.timers.insert(id, Timer { deadline_ms, interval: interval.then_some(delay.max(1)) });
        Ok(id)
    }

    fn timer_clear(&mut self, id: u64) -> Result<(), String> {
        let hash = hash_parts(&[id.to_string().as_bytes()]);
        if let Step::Live = self.journal.begin("timer_clear", &hash)? {
            self.journal.append("timer_clear", hash, None, Vec::new());
        }
        self.timers.remove(&id);
        Ok(())
    }

    fn fetch(
        &mut self,
        url: String,
        method: String,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
        has_body: bool,
    ) -> Result<u64, String> {
        let mut parts: Vec<&[u8]> = vec![url.as_bytes(), method.as_bytes()];
        for (name, value) in &headers {
            parts.push(name.as_bytes());
            parts.push(value.as_bytes());
        }
        let flag = [has_body as u8];
        parts.push(&body);
        parts.push(&flag);
        let hash = hash_parts(&parts);
        let id = match self.journal.begin("fetch", &hash)? {
            Step::Replayed(entry) => {
                let id = entry.seq;
                if self.journal.recorded_fetch_result(id).is_some() {
                    self.fetches.insert(id, FetchState::Recorded);
                    return Ok(id);
                }
                // The intent is durable but no response was recorded: the request may or may not have
                // reached the server. Only a request carrying an Idempotency-Key may be sent again.
                if !has_idempotency_key(&headers) {
                    return Err(format!("interrupted non-idempotent op fetch at seq {id}"));
                }
                id
            }
            Step::Live => {
                let id = self.journal.append("fetch", hash, None, Vec::new());
                // The intent (and every buffered clock/timer entry before it) is fsynced before the send.
                self.flush(true)?;
                id
            }
        };
        self.fetches.insert(id, FetchState::InFlight);
        let sender = self.sender.clone();
        let client = self.client.clone();
        self.tasks.push(tokio::spawn(async move {
            let outcome = send(client, url, method, headers, body, has_body).await;
            let _ = sender.send(Done::Fetch(FetchDone { id, outcome }));
        }));
        Ok(id)
    }

    /// A completion the journal recorded: hand it out only when the code has asked for it.
    fn replay_completion(&mut self, head: Entry) -> Result<Value, String> {
        match head.op.as_str() {
            "timer_fire" => {
                let id: u64 = head.args_hash.parse().map_err(|_| "bad timer_fire entry".to_owned())?;
                let Some(timer) = self.timers.get_mut(&id) else {
                    return Err(format!(
                        "nondeterminism at seq {}: expected timer_fire, got no armed timer {id}",
                        head.seq
                    ));
                };
                if timer.interval.is_some() {
                    if let Some(next) = head.result.as_deref().and_then(|text| text.parse().ok()) {
                        timer.deadline_ms = next;
                    }
                } else {
                    self.timers.remove(&id);
                }
                self.journal.begin("timer_fire", &head.args_hash)?;
                Ok(json!({ "t": "timer", "id": id }))
            }
            "fetch_result" => {
                let id: u64 = head.args_hash.parse().map_err(|_| "bad fetch_result entry".to_owned())?;
                if !matches!(self.fetches.get(&id), Some(FetchState::Recorded)) {
                    return Err(format!(
                        "nondeterminism at seq {}: expected fetch_result, got no pending fetch {id}",
                        head.seq
                    ));
                }
                self.fetches.remove(&id);
                self.journal.begin("fetch_result", &head.args_hash)?;
                self.bodies.insert(id, head.blob.clone());
                Ok(fetch_event(id, head.result.as_deref().unwrap_or("{}")))
            }
            "proc_chunk" | "proc_exit" => self.replay_proc(head),
            other => Err(format!(
                "nondeterminism at seq {}: expected {other}, got a wait for the next event",
                head.seq
            )),
        }
    }

    fn live_fetch_done(&mut self, done: FetchDone) -> Result<Value, String> {
        let (meta, blob) = match done.outcome {
            Ok(response) => (
                json!({ "status": response.status, "headers": response.headers }).to_string(),
                response.body,
            ),
            Err(error) => (json!({ "error": error }).to_string(), Vec::new()),
        };
        self.journal.append("fetch_result", done.id.to_string(), Some(meta.clone()), blob.clone());
        // The result is durable before JS can see it.
        self.flush(true)?;
        self.fetches.remove(&done.id);
        self.bodies.insert(done.id, blob);
        Ok(fetch_event(done.id, &meta))
    }
}

fn fetch_event(id: u64, meta: &str) -> Value {
    let mut event: Value = serde_json::from_str(meta).unwrap_or_else(|_| json!({}));
    event["t"] = json!("fetch");
    event["id"] = json!(id);
    event
}

async fn send(
    client: Client,
    url: String,
    method: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    has_body: bool,
) -> Result<FetchResponse, String> {
    let mut builder = hyper::Request::builder().method(method.as_str()).uri(url.as_str());
    for (name, value) in &headers {
        builder = builder.header(name.as_str(), value.as_str());
    }
    let body = if has_body { Bytes::from(body) } else { Bytes::new() };
    let request = builder.body(Full::new(body)).map_err(|error| error.to_string())?;
    let response = client.request(request).await.map_err(|error| {
        let mut message = error.to_string();
        let mut source = std::error::Error::source(&error);
        while let Some(cause) = source {
            message.push_str(&format!(": {cause}"));
            source = cause.source();
        }
        message
    })?;
    let (parts, body) = response.into_parts();
    let body = body.collect().await.map_err(|error| error.to_string())?.to_bytes();
    let headers = parts
        .headers
        .iter()
        .map(|(name, value)| (name.as_str().to_owned(), String::from_utf8_lossy(value.as_bytes()).into_owned()))
        .collect();
    Ok(FetchResponse { status: parts.status.as_u16(), headers, body: body.to_vec() })
}

pub(crate) fn with_ctx<T>(
    state: &OpState,
    idle: impl FnOnce() -> Result<T, String>,
    run: impl FnOnce(&mut Ctx) -> Result<T, String>,
) -> Result<T, JsErrorBox> {
    let shared = state.borrow::<Shared>().clone();
    let mut guard = shared.borrow_mut();
    let result = match guard.as_mut() {
        Some(ctx) => {
            let result = if ctx.native_depth > 0 {
                Err("journaled op inside native callback".to_owned())
            } else {
                run(ctx)
            };
            if let Err(message) = &result {
                // User code may swallow the exception; the invocation still fails.
                ctx.failure.get_or_insert_with(|| message.clone());
            }
            result
        }
        None => idle(),
    };
    result.map_err(JsErrorBox::generic)
}

thread_local! {
    static IDLE_RNG: RefCell<Option<ChaCha20Rng>> = const { RefCell::new(None) };
}

/// Randomness outside an action (actor construction) is unjournaled and OS-seeded.
pub(crate) fn with_rng<T>(state: &OpState, run: impl FnOnce(&mut ChaCha20Rng) -> T) -> T {
    let shared = state.borrow::<Shared>().clone();
    let mut guard = shared.borrow_mut();
    if let Some(ctx) = guard.as_mut() {
        return run(&mut ctx.rng);
    }
    IDLE_RNG.with(|cell| {
        let mut slot = cell.borrow_mut();
        let rng = slot.get_or_insert_with(|| {
            let mut seed = [0u8; 32];
            os_random(&mut seed);
            ChaCha20Rng::from_seed(seed)
        });
        run(rng)
    })
}

pub(crate) const OUTSIDE_ACTION: &str = "not available outside an actor action";

/// One journaled clock read for a node polyfill op (fs mtime, hrtime): replayed from the journal
/// during recovery, so a re-run action writes the same timestamps. Errors outside an action.
pub(crate) fn journaled_clock(state: &OpState) -> Result<i64, JsErrorBox> {
    with_ctx(state, || Err(OUTSIDE_ACTION.to_owned()), |ctx| ctx.clock("now")).map(|ms| ms as i64)
}

#[op2(fast)]
fn op_k_clock(state: &mut OpState, #[string] kind: &str) -> Result<f64, JsErrorBox> {
    with_ctx(state, || Ok(live_clock(kind)), |ctx| ctx.clock(kind))
}

#[op2(fast)]
fn op_k_random_f64(state: &mut OpState) -> f64 {
    with_rng(state, |rng| (rng.next_u64() >> 11) as f64 / (1u64 << 53) as f64)
}

#[op2(fast)]
fn op_k_random_fill(state: &mut OpState, #[buffer] buffer: &mut [u8]) {
    with_rng(state, |rng| rng.fill_bytes(buffer));
}

#[op2]
#[string]
fn op_k_random_uuid(state: &mut OpState) -> String {
    let mut bytes = [0u8; 16];
    with_rng(state, |rng| rng.fill_bytes(&mut bytes));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = crate::journal::hex(&bytes);
    format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32])
}

#[op2(fast)]
fn op_k_timer_set(state: &mut OpState, delay: f64, interval: bool) -> Result<f64, JsErrorBox> {
    with_ctx(state, || Err(OUTSIDE_ACTION.to_owned()), |ctx| ctx.timer_set(delay as u64, interval))
        .map(|id| id as f64)
}

#[op2(fast)]
fn op_k_timer_clear(state: &mut OpState, id: f64) -> Result<(), JsErrorBox> {
    with_ctx(state, || Ok(()), |ctx| ctx.timer_clear(id as u64))
}

#[op2]
fn op_k_fetch(
    state: &mut OpState,
    #[string] url: String,
    #[string] method: String,
    #[serde] headers: Vec<(String, String)>,
    #[buffer] body: &[u8],
    has_body: bool,
) -> Result<f64, JsErrorBox> {
    with_ctx(
        state,
        || Err(OUTSIDE_ACTION.to_owned()),
        |ctx| ctx.fetch(url, method, headers, body.to_vec(), has_body),
    )
    .map(|id| id as f64)
}

#[op2]
#[buffer]
fn op_k_fetch_body(state: &mut OpState, id: f64) -> Result<Vec<u8>, JsErrorBox> {
    with_ctx(state, || Err(OUTSIDE_ACTION.to_owned()), |ctx| {
        Ok(ctx.bodies.remove(&(id as u64)).unwrap_or_default())
    })
}


#[derive(Clone)]
pub(crate) struct ActorBinding {
    pub(crate) host: std::sync::Arc<crate::host::Host>,
    pub(crate) key: crate::actor::ActorKey,
    pub(crate) segment: Rc<RefCell<ActorSegment>>,
}

pub(crate) struct ActorSegment {
    pub(crate) store: crate::store::Store,
    pub(crate) overlay: Rc<RefCell<crate::node::overlay::Overlay>>,
    pub(crate) version: u64,
    pub(crate) snapshot: Vec<u8>,
}

impl ActorBinding {
    pub(crate) fn new(
        host: std::sync::Arc<crate::host::Host>,
        key: crate::actor::ActorKey,
        store: crate::store::Store,
        version: u64,
        snapshot: Vec<u8>,
    ) -> Self {
        let overlay = Rc::new(RefCell::new(crate::node::overlay::Overlay::new(
            store.connection(),
        )));
        Self {
            host,
            key,
            segment: Rc::new(RefCell::new(ActorSegment {
                store,
                overlay,
                version,
                snapshot,
            })),
        }
    }
}

/// A days root transaction: code that is not an actor (a worker request) calling actors. It has no
/// journal; sends it stages die with it, and spawn ids derive from its own seed.
#[derive(Clone)]
pub(crate) struct RootBinding {
    pub(crate) host: std::sync::Arc<crate::host::Host>,
    pub(crate) app_id: String,
    pub(crate) root_id: String,
    pub(crate) seed: [u8; 32],
    pub(crate) seq: Rc<std::cell::Cell<u64>>,
    /// Set once the request's root transaction ended; later actor ops from this heap are rejected.
    pub(crate) finished: Rc<std::cell::Cell<bool>>,
    /// Set once this root spawned, resolved, called, read or staged anything: a storage swap after
    /// that would split the root across two storages.
    pub(crate) staged: Rc<std::cell::Cell<bool>>,
}

impl RootBinding {
    fn next_seq(&self) -> u64 {
        let seq = self.seq.get() + 1;
        self.seq.set(seq);
        seq
    }

    fn checked(&self) -> Result<(), JsErrorBox> {
        if self.finished.get() {
            return Err(JsErrorBox::generic(
                "root transaction already finished: run actor ops before the response, or inside their own root",
            ));
        }
        if self.host.apps.contains_key(&self.app_id) {
            Ok(())
        } else {
            Err(JsErrorBox::generic(format!(
                "no actor app named {} for worker {}",
                self.app_id, self.app_id
            )))
        }
    }

    fn caller(&self) -> crate::actor::ActorKey {
        (self.app_id.clone(), String::new(), String::new())
    }
}

fn root_binding(state: &OpState) -> Option<RootBinding> {
    state.try_borrow::<RootBinding>().cloned()
}

fn actor_binding(state: &OpState) -> Result<ActorBinding, JsErrorBox> {
    state
        .try_borrow::<ActorBinding>()
        .cloned()
        .ok_or_else(|| JsErrorBox::generic("Stateful Actor host unavailable"))
}

// The intent is durable before a side effect; its seq also names the target's idempotency key.
fn actor_begin(
    state: &OpState,
    op: &str,
    hash: String,
) -> Result<(Shared, u64, Option<Vec<u8>>), JsErrorBox> {
    let shared = state.borrow::<Shared>().clone();
    let (seq, recorded) = with_ctx(
        state,
        || Err(OUTSIDE_ACTION.to_owned()),
        |ctx| {
            let seq = match ctx.journal.begin(op, &hash)? {
                Step::Replayed(entry) => entry.seq,
                Step::Live => {
                    let seq = ctx.journal.append(op, hash, None, Vec::new());
                    ctx.flush(true)?;
                    seq
                }
            };
            let result_op = format!("{op}_result");
            let recorded = match ctx.journal.begin(&result_op, &seq.to_string())? {
                Step::Replayed(entry) => Some(entry.blob),
                Step::Live => None,
            };
            Ok((seq, recorded))
        },
    )?;
    Ok((shared, seq, recorded))
}

fn actor_end(shared: &Shared, op: &str, seq: u64, bytes: Vec<u8>) -> Result<Vec<u8>, JsErrorBox> {
    let mut guard = shared.borrow_mut();
    let ctx = guard
        .as_mut()
        .ok_or_else(|| JsErrorBox::generic(OUTSIDE_ACTION))?;
    ctx.journal.append(
        &format!("{op}_result"),
        seq.to_string(),
        None,
        bytes.clone(),
    );
    ctx.flush(true).map_err(JsErrorBox::generic)?;
    Ok(bytes)
}

fn actor_invocation(shared: &Shared) -> Result<String, JsErrorBox> {
    shared
        .borrow()
        .as_ref()
        .map(|ctx| ctx.id.clone())
        .ok_or_else(|| JsErrorBox::generic(OUTSIDE_ACTION))
}

#[op2]
#[serde]
fn op_k_actor_self(state: &mut OpState) -> Result<(String, String), JsErrorBox> {
    if root_binding(state).is_some() {
        return Ok((String::new(), String::new()));
    }
    let binding = actor_binding(state)?;
    Ok((binding.key.1, binding.key.2))
}

#[op2(nofast)]
fn op_k_actor_commit(state: &mut OpState, #[buffer] snapshot: &[u8]) -> Result<f64, JsErrorBox> {
    if root_binding(state).is_some() {
        return Ok(0.0);
    }
    let binding = actor_binding(state)?;
    let shared = state.borrow::<Shared>().clone();
    let id = actor_invocation(&shared)?;
    let mut segment = binding.segment.borrow_mut();
    if snapshot != segment.snapshot {
        let version = segment.version + 1;
        let overlay = segment.overlay.clone();
        segment
            .store
            .commit(&overlay, version, snapshot, &id)
            .map_err(|error| JsErrorBox::generic(error.to_string()))?;
        segment.version = version;
        segment.snapshot = snapshot.to_vec();
    }
    Ok(segment.version as f64)
}

#[op2]
#[string]
async fn op_k_actor_spawn(
    state: Rc<RefCell<OpState>>,
    #[string] actor_type: String,
    #[buffer(copy)] input: Vec<u8>,
    #[string] key: String,
) -> Result<String, JsErrorBox> {
    let root = root_binding(&state.borrow());
    if let Some(root) = root {
        root.checked()?;
        root.staged.set(true);
        let seq = root.next_seq();
        let id = hash_parts(&[&root.seed, &seq.to_le_bytes()]);
        root.host
            .spawn_actor(&root.app_id, &actor_type, &id, &input, &key, &root.root_id)
            .await
            .map_err(JsErrorBox::generic)?;
        return Ok(id);
    }
    let (binding, shared, seq, recorded) = {
        let state = state.borrow();
        let binding = actor_binding(&state)?;
        let (shared, seq, recorded) = actor_begin(
            &state,
            "actor_spawn",
            hash_parts(&[actor_type.as_bytes(), &input, key.as_bytes()]),
        )?;
        (binding, shared, seq, recorded)
    };
    if let Some(bytes) = recorded {
        return String::from_utf8(bytes).map_err(|error| JsErrorBox::generic(error.to_string()));
    }
    let parent = actor_invocation(&shared)?;
    let seed = shared
        .borrow()
        .as_ref()
        .map(|ctx| ctx.seed)
        .ok_or_else(|| JsErrorBox::generic(OUTSIDE_ACTION))?;
    let id = hash_parts(&[&seed, &seq.to_le_bytes()]);
    binding
        .host
        .spawn_actor(&binding.key.0, &actor_type, &id, &input, &key, &parent)
        .await
        .map_err(JsErrorBox::generic)?;
    actor_end(&shared, "actor_spawn", seq, id.as_bytes().to_vec())?;
    Ok(id)
}

#[op2]
#[string]
async fn op_k_actor_resolve(
    state: Rc<RefCell<OpState>>,
    #[string] actor_type: String,
    #[string] key: String,
) -> Result<Option<String>, JsErrorBox> {
    let state = state.borrow();
    if let Some(root) = root_binding(&state) {
        root.checked()?;
        root.staged.set(true);
        return root
            .host
            .resolve_actor(&root.app_id, &actor_type, &key)
            .map_err(JsErrorBox::generic);
    }
    let binding = actor_binding(&state)?;
    let (shared, seq, recorded) = actor_begin(
        &state,
        "actor_resolve",
        hash_parts(&[actor_type.as_bytes(), key.as_bytes()]),
    )?;
    let bytes = match recorded {
        Some(bytes) => bytes,
        None => {
            let result = binding
                .host
                .resolve_actor(&binding.key.0, &actor_type, &key)
                .map_err(JsErrorBox::generic)?;
            actor_end(
                &shared,
                "actor_resolve",
                seq,
                serde_json::to_vec(&result)
                    .map_err(|error| JsErrorBox::generic(error.to_string()))?,
            )?
        }
    };
    serde_json::from_slice(&bytes).map_err(|error| JsErrorBox::generic(error.to_string()))
}

#[op2]
#[buffer]
async fn op_k_actor_call(
    state: Rc<RefCell<OpState>>,
    #[string] actor_type: String,
    #[string] id: String,
    #[string] action: String,
    #[buffer(copy)] args: Vec<u8>,
) -> Result<Vec<u8>, JsErrorBox> {
    let root = root_binding(&state.borrow());
    if let Some(root) = root {
        root.checked()?;
        root.staged.set(true);
        let seq = root.next_seq();
        let reply = root
            .host
            .call_actor(&root.caller(), &root.root_id, seq, &actor_type, &id, &action, &args)
            .await;
        return match reply {
            Ok(bytes) => Ok(bytes),
            Err(message) => serde_json::to_vec(
                &json!({"ok":false,"error":{"name":"ActorActionError","message":message}}),
            )
            .map_err(|error| JsErrorBox::generic(error.to_string())),
        };
    }
    let (binding, shared, seq, recorded) = {
        let state = state.borrow();
        let binding = actor_binding(&state)?;
        let (shared, seq, recorded) = actor_begin(
            &state,
            "actor_call",
            hash_parts(&[
                actor_type.as_bytes(),
                id.as_bytes(),
                action.as_bytes(),
                &args,
            ]),
        )?;
        (binding, shared, seq, recorded)
    };
    if let Some(bytes) = recorded {
        return Ok(bytes);
    }
    // Reply bytes are UTF-8 JSON {ok,value|error}; value is an array of V8-serialized bytes.
    let parent = actor_invocation(&shared)?;
    let reply = binding
        .host
        .call_actor(&binding.key, &parent, seq, &actor_type, &id, &action, &args)
        .await;
    let reply = match reply {
        Ok(bytes) => bytes,
        Err(message) => serde_json::to_vec(
            &json!({"ok":false,"error":{"name":"ActorActionError","message":message}}),
        )
        .map_err(|error| JsErrorBox::generic(error.to_string()))?,
    };
    actor_end(&shared, "actor_call", seq, reply)
}

#[op2]
#[buffer]
async fn op_k_actor_read(
    state: Rc<RefCell<OpState>>,
    #[string] actor_type: String,
    #[string] id: String,
) -> Result<Vec<u8>, JsErrorBox> {
    // Wire format: 8-byte little-endian u64 version followed by V8 snapshot bytes.
    let state = state.borrow();
    if let Some(root) = root_binding(&state) {
        root.checked()?;
        root.staged.set(true);
        return root
            .host
            .read_actor(&root.app_id, &actor_type, &id)
            .map_err(JsErrorBox::generic);
    }
    let binding = actor_binding(&state)?;
    let (shared, seq, recorded) = actor_begin(
        &state,
        "actor_read",
        hash_parts(&[actor_type.as_bytes(), id.as_bytes()]),
    )?;
    if let Some(bytes) = recorded {
        return Ok(bytes);
    }
    let bytes = binding.host.read_actor(&binding.key.0, &actor_type, &id)
        .map_err(JsErrorBox::generic)?;
    actor_end(&shared, "actor_read", seq, bytes)
}

fn storage_root(state: &Rc<RefCell<OpState>>) -> Result<RootBinding, JsErrorBox> {
    let root = root_binding(&state.borrow())
        .ok_or_else(|| JsErrorBox::generic("storage fork needs a worker request"))?;
    if !root.host.test_mode {
        return Err(JsErrorBox::generic("storage fork needs --test-mode"));
    }
    root.checked()?;
    if root.staged.get() {
        return Err(JsErrorBox::generic("storage fork: the current request already staged actor work"));
    }
    Ok(root)
}

#[op2]
async fn op_k_storage_fork(state: Rc<RefCell<OpState>>) -> Result<(), JsErrorBox> {
    let root = storage_root(&state)?;
    root.host.fork_storage().await.map_err(JsErrorBox::generic)
}

#[op2]
async fn op_k_storage_drop(state: Rc<RefCell<OpState>>) -> Result<(), JsErrorBox> {
    let root = storage_root(&state)?;
    root.host.drop_storage_fork().await.map_err(JsErrorBox::generic)
}

#[op2(fast)]
fn op_k_actor_detach(
    state: &mut OpState,
    #[string] actor_type: String,
    #[string] id: String,
    #[string] action: String,
    #[buffer] args: &[u8],
    #[string] kind: String,
    value: f64,
) -> Result<(), JsErrorBox> {
    if !value.is_finite() {
        return Err(JsErrorBox::generic("invalid detached schedule"));
    }
    let (due_ms, after_ms) = match kind.as_str() {
        "after" => (0.0, Some(value)),
        "at" => (value, None),
        _ => return Err(JsErrorBox::generic("invalid detached schedule")),
    };
    if let Some(root) = root_binding(state) {
        root.checked()?;
        root.staged.set(true);
        let seq = root.next_seq();
        return root
            .host
            .stage_root_detached(
                &root.root_id,
                seq,
                (&actor_type, &id, &action),
                args,
                due_ms,
                after_ms,
                &root.app_id,
            )
            .map_err(JsErrorBox::generic);
    }
    let binding = actor_binding(state)?;
    with_ctx(
        state,
        || Err(OUTSIDE_ACTION.to_owned()),
        |ctx| {
            let hash = hash_parts(&[
                actor_type.as_bytes(),
                id.as_bytes(),
                action.as_bytes(),
                args,
                kind.as_bytes(),
                &value.to_le_bytes(),
            ]);
            let seq = match ctx.journal.begin("actor_detach", &hash)? {
                Step::Replayed(entry) => entry.seq,
                Step::Live => ctx.journal.append("actor_detach", hash, None, Vec::new()),
            };
            ctx.db
                .stage_detached(&ctx.id, seq, &actor_type, &id, &action, args, due_ms, after_ms, &binding.key.0)
                .map_err(|error| error.to_string())?;
            ctx.flush(true)?;
            binding.host.wake_detached();
            Ok(())
        },
    )
}

extension!(
    katsudou_ops,
    ops = [
        op_k_clock,
        op_k_random_f64,
        op_k_random_fill,
        op_k_random_uuid,
        op_k_timer_set,
        op_k_timer_clear,
        op_k_fetch,
        op_k_fetch_body,
        op_k_actor_self,
        op_k_actor_commit,
        op_k_actor_spawn,
        op_k_actor_resolve,
        op_k_actor_call,
        op_k_actor_read,
        op_k_actor_detach,
        op_k_storage_fork,
        op_k_storage_drop,
    ],
);

pub(crate) fn extension() -> deno_core::Extension {
    katsudou_ops::init()
}

pub(crate) struct Start {
    pub(crate) db: Rc<IntentDb>,
    pub(crate) id: String,
    pub(crate) seed: [u8; 32],
    pub(crate) recorded: Vec<Entry>,
    pub(crate) client: Client,
}

pub(crate) fn begin(shared: &Shared, start: Start) -> mpsc::UnboundedReceiver<Done> {
    let (sender, receiver) = mpsc::unbounded_channel();
    *shared.borrow_mut() = Some(Ctx {
        db: start.db,
        id: start.id,
        journal: Journal::new(start.recorded),
        rng: ChaCha20Rng::from_seed(start.seed),
        seed: start.seed,
        timers: BTreeMap::new(),
        fetches: HashMap::new(),
        bodies: HashMap::new(),
        sender,
        procs: HashMap::new(),
        client: start.client,
        failure: None,
        native_depth: 0,
        tasks: Vec::new(),
    });
    receiver
}

/// Ends the invocation and returns the journal entries that were never flushed.
pub(crate) fn finish(shared: &Shared) -> Vec<Entry> {
    shared.borrow_mut().take().map(|mut ctx| ctx.journal.take_buffer()).unwrap_or_default()
}

pub(crate) fn failure(shared: &Shared) -> Option<String> {
    shared.borrow().as_ref().and_then(|ctx| ctx.failure.clone())
}

/// An action whose promise settled must also have consumed everything the journal recorded.
pub(crate) fn unconsumed(shared: &Shared) -> Option<String> {
    let guard = shared.borrow();
    let head = guard.as_ref()?.journal.peek()?;
    Some(format!(
        "nondeterminism at seq {}: expected {}, got end of action",
        head.seq, head.op
    ))
}

/// The next completion to hand to JS. Called only when JS is quiescent (microtasks drained), so
/// during replay the recorded order is reproduced exactly; live, completions are recorded in the
/// order they arrive.
pub(crate) async fn next_event(
    shared: &Shared,
    receiver: &mut mpsc::UnboundedReceiver<Done>,
) -> Result<Value, String> {
    loop {
        let wait = {
            let mut guard = shared.borrow_mut();
            let ctx = guard.as_mut().ok_or("no running invocation")?;
            if let Some(head) = ctx.journal.peek().cloned() {
                return ctx.replay_completion(head);
            }
            let now = now_ms();
            let earliest = ctx
                .timers
                .iter()
                .min_by_key(|(id, timer)| (timer.deadline_ms, **id))
                .map(|(id, timer)| (*id, timer.deadline_ms));
            if let Some((id, deadline)) = earliest {
                if deadline <= now {
                    let timer = ctx.timers.get_mut(&id).ok_or("timer vanished")?;
                    let next = timer.interval.map(|period| now + period as i64);
                    match next {
                        Some(next) => timer.deadline_ms = next,
                        None => {
                            ctx.timers.remove(&id);
                        }
                    }
                    ctx.journal.append(
                        "timer_fire",
                        id.to_string(),
                        next.map(|value| value.to_string()),
                        Vec::new(),
                    );
                    return Ok(json!({ "t": "timer", "id": id }));
                }
            }
            let in_flight = ctx.fetches.values().any(|state| matches!(state, FetchState::InFlight));
            let in_flight = in_flight || ctx.procs_running();
            if earliest.is_none() && !in_flight {
                return Err("action is waiting on nothing: no timer, fetch or process can wake it".to_owned());
            }
            earliest.map(|(_, deadline)| Duration::from_millis((deadline - now).max(0) as u64))
        };
        let done = match wait {
            Some(duration) => tokio::select! {
                done = receiver.recv() => done,
                () = tokio::time::sleep(duration) => continue,
            },
            None => receiver.recv().await,
        };
        let done = done.ok_or("fetch channel closed")?;
        let mut guard = shared.borrow_mut();
        let ctx = guard.as_mut().ok_or("no running invocation")?;
        return match done {
            Done::Fetch(done) => ctx.live_fetch_done(done),
            Done::Proc(done) => ctx.live_proc_done(done),
        };
    }
}

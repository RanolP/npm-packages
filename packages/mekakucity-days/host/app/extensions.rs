//! The extensions of every isolate, app and actor alike. `build.rs` evaluates them into a V8 snapshot and the host
//! starts every isolate from it, so both compile this file. The snapshot carries the extensions' JavaScript:
//! deno_core reads it from the crates' source directories, which exist only where the binary was built.

use deno_core::{
    AsyncRefCell, CancelFuture, CancelHandle, JsBuffer, OpState, RcRef, Resource, ResourceId, ToJsBuffer, op2,
};
use deno_error::JsErrorBox;
use sha2::Digest;
use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::rc::Rc;
use std::sync::Arc;

/// What an app answers a request with, before its body.
pub enum Reply {
    Head { status: u16, headers: Vec<(String, String)> },
    /// The handler failed before it produced a response.
    Error(String),
}

/// A piece of a response body, or the error that cuts it short.
pub type Chunk = Result<Vec<u8>, String>;

/// A request an app isolate is answering. The host reads `reply` for the head, then the body from the receiving end
/// of `body`; a body sender with room for one chunk makes the app wait while the client reads slower than it writes.
pub struct Exchange {
    pub reply: Option<tokio::sync::oneshot::Sender<Reply>>,
    pub body: tokio::sync::mpsc::Sender<Chunk>,
}

/// The requests an app isolate is answering, by id.
#[derive(Default)]
pub struct Exchanges(pub HashMap<u32, Exchange>);

#[op2]
fn op_app_respond_head(state: &mut OpState, #[smi] id: u32, #[smi] status: u32, #[serde] headers: Vec<(String, String)>) {
    let reply = state.borrow_mut::<Exchanges>().0.get_mut(&id).and_then(|exchange| exchange.reply.take());
    if let Some(reply) = reply {
        let _ = reply.send(Reply::Head { status: status as u16, headers });
    }
}

/// Sends a piece of the body once the client has taken the one before. Resolves `false` when the client is gone.
#[op2]
async fn op_app_respond_chunk(state: Rc<RefCell<OpState>>, #[smi] id: u32, #[buffer] chunk: JsBuffer) -> bool {
    let body = state.borrow().borrow::<Exchanges>().0.get(&id).map(|exchange| exchange.body.clone());
    match body {
        Some(body) => body.send(Ok(chunk.to_vec())).await.is_ok(),
        None => false,
    }
}

#[op2(fast)]
fn op_app_respond_end(state: &mut OpState, #[smi] id: u32) {
    state.borrow_mut::<Exchanges>().0.remove(&id);
}

/// Fails the request: before its head, the host answers with an error status; after it, the body is cut short.
#[op2]
async fn op_app_respond_error(state: Rc<RefCell<OpState>>, #[smi] id: u32, #[string] message: String) {
    let exchange = state.borrow_mut().borrow_mut::<Exchanges>().0.remove(&id);
    if let Some(Exchange { reply, body }) = exchange {
        match reply {
            Some(reply) => {
                let _ = reply.send(Reply::Error(message));
            }
            None => {
                let _ = body.send(Err(message)).await;
            }
        }
    }
}

/// `node:crypto` `createHash`, for the algorithms apps use.
#[op2]
#[buffer]
fn op_app_digest(#[string] algorithm: &str, #[buffer] data: &[u8]) -> Result<Vec<u8>, JsErrorBox> {
    match algorithm {
        "sha256" => Ok(sha2::Sha256::digest(data).to_vec()),
        "sha384" => Ok(sha2::Sha384::digest(data).to_vec()),
        "sha512" => Ok(sha2::Sha512::digest(data).to_vec()),
        _ => Err(JsErrorBox::type_error(format!("Digest method not supported: {algorithm}"))),
    }
}

/// Reads the static asset at `path` (an URL path) under the `assets` directory, or `null` when there is none.
#[op2]
#[buffer]
fn op_app_asset(#[string] assets: &str, #[string] path: &str) -> Option<Vec<u8>> {
    let relative = std::path::Path::new(path.trim_start_matches('/'));
    if !relative.components().all(|part| matches!(part, std::path::Component::Normal(_))) {
        return None;
    }
    std::fs::read(std::path::Path::new(assets).join(relative)).ok()
}

#[derive(serde::Deserialize)]
pub struct FetchRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<JsBuffer>,
}

/// A body read one chunk at a time, `None` once it ends: a fetch's response body, or an incoming request's.
pub trait BodySource {
    fn next(&mut self) -> Pin<Box<dyn Future<Output = Result<Option<Vec<u8>>, String>> + '_>>;
}

pub struct FetchResponse {
    pub status: u16,
    pub status_text: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Box<dyn BodySource>,
}

/// Sends an app's outbound requests. The host puts one in each app isolate's state; build.rs never fetches, so
/// it does not need the HTTP client.
pub trait Fetcher {
    fn fetch(&self, request: FetchRequest) -> Pin<Box<dyn Future<Output = Result<FetchResponse, String>>>>;
}

pub type SharedFetcher = Rc<dyn Fetcher>;

/// A body being read. Closing it cancels the read in progress and drops the connection.
struct BodyResource {
    body: AsyncRefCell<Box<dyn BodySource>>,
    cancel: CancelHandle,
}

/// Lets JS read `body` with `op_app_body_read`.
pub fn add_body(state: &mut OpState, body: Box<dyn BodySource>) -> ResourceId {
    state.resource_table.add(BodyResource { body: AsyncRefCell::new(body), cancel: CancelHandle::new() })
}

impl Resource for BodyResource {
    fn name(&self) -> Cow<'_, str> {
        "appBody".into()
    }

    fn close(self: Rc<Self>) {
        self.cancel.cancel();
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FetchHead {
    status: u16,
    status_text: String,
    url: String,
    headers: Vec<(String, String)>,
    body: ResourceId,
}

fn aborted() -> JsErrorBox {
    JsErrorBox::generic("The body was aborted")
}

/// A handle `op_app_fetch` gives up on when JS closes it, for a signal that aborts before the headers arrive.
#[op2(fast)]
#[smi]
fn op_app_fetch_cancel_handle(state: &mut OpState) -> ResourceId {
    state.resource_table.add(CancelHandle::new())
}

/// Sends the request and resolves with its response head; the body stays in the resource `body`.
#[op2]
#[serde]
async fn op_app_fetch(
    state: Rc<RefCell<OpState>>,
    #[serde] request: FetchRequest,
    #[smi] cancel: ResourceId,
) -> Result<FetchHead, JsErrorBox> {
    let (fetcher, cancel) = {
        let state = state.borrow();
        (state.try_borrow::<SharedFetcher>().cloned(), state.resource_table.get::<CancelHandle>(cancel))
    };
    let fetcher = fetcher.ok_or_else(|| JsErrorBox::type_error("This isolate cannot fetch"))?;
    let cancel = cancel.map_err(|_| aborted())?;
    let response = fetcher.fetch(request).or_cancel(cancel).await.map_err(|_| aborted())?.map_err(JsErrorBox::type_error)?;
    let body = add_body(&mut state.borrow_mut(), response.body);
    Ok(FetchHead { status: response.status, status_text: response.status_text, url: response.url, headers: response.headers, body })
}

/// The next chunk of a body, or `null` once it ends.
#[op2]
#[serde]
async fn op_app_body_read(state: Rc<RefCell<OpState>>, #[smi] rid: ResourceId) -> Result<Option<ToJsBuffer>, JsErrorBox> {
    let resource = state.borrow().resource_table.get::<BodyResource>(rid).map_err(|_| aborted())?;
    let cancel = RcRef::map(&resource, |resource| &resource.cancel);
    let mut body = RcRef::map(&resource, |resource| &resource.body).borrow_mut().await;
    let chunk = body.next().or_cancel(cancel).await.map_err(|_| aborted())?.map_err(JsErrorBox::type_error)?;
    Ok(chunk.map(Into::into))
}

/// An app's actors: its state file and the isolates its actors run in. The host puts one in the state of an app
/// isolate whose deploy has a state file; build.rs never runs actors, so it does not need SQLite.
pub trait ActorHost {
    /// Opens the state file once no other version of the app holds it, and starts the actor isolates.
    fn open(&self) -> Pin<Box<dyn Future<Output = Result<(), String>> + '_>>;
    /// Runs `sql` with `params` (a JSON array). `mode` is `exec`, `run`, `get` or `all`; answers JSON.
    fn sql(&self, sql: &str, params: &str, mode: &str) -> Result<String, String>;
    fn close_store(&self);
    /// Sends a protocol line to the actor isolates.
    fn send(&self, line: String) -> Result<(), String>;
    /// The next line from the actor isolates, or `None` once they all stopped.
    fn receive(&self) -> Pin<Box<dyn Future<Output = Option<String>>>>;
    fn close_actors(&self);
}

pub type SharedActorHost = Rc<dyn ActorHost>;

fn actor_host(state: &OpState) -> Result<SharedActorHost, JsErrorBox> {
    state.try_borrow::<SharedActorHost>().cloned().ok_or_else(|| JsErrorBox::type_error("This app has no state file for actors"))
}

#[op2]
async fn op_app_actors_open(state: Rc<RefCell<OpState>>) -> Result<(), JsErrorBox> {
    let host = actor_host(&state.borrow())?;
    host.open().await.map_err(JsErrorBox::generic)
}

#[op2]
#[string]
fn op_app_actors_sql(state: &mut OpState, #[string] sql: &str, #[string] params: &str, #[string] mode: &str) -> Result<String, JsErrorBox> {
    actor_host(state)?.sql(sql, params, mode).map_err(JsErrorBox::generic)
}

#[op2(fast)]
fn op_app_actors_close_store(state: &mut OpState) -> Result<(), JsErrorBox> {
    actor_host(state)?.close_store();
    Ok(())
}

#[op2(fast)]
fn op_app_actors_send(state: &mut OpState, #[string] line: String) -> Result<(), JsErrorBox> {
    actor_host(state)?.send(line).map_err(JsErrorBox::generic)
}

/// The next line from the actor isolates, or `""` once they all stopped: no line is empty.
#[op2]
#[string]
async fn op_app_actors_receive(state: Rc<RefCell<OpState>>) -> Result<String, JsErrorBox> {
    let host = actor_host(&state.borrow())?;
    Ok(host.receive().await.unwrap_or_default())
}

#[op2(fast)]
fn op_app_actors_close(state: &mut OpState) -> Result<(), JsErrorBox> {
    actor_host(state)?.close_actors();
    Ok(())
}

/// The in-memory SQLite databases of `node:sqlite`. The host puts one in the state of an app isolate without a heap
/// limit, since their memory is outside the V8 heap that the limit counts; build.rs never opens one.
pub trait MemorySqlite {
    /// Opens an empty database and answers its id.
    fn open(&self, foreign_keys: bool, double_quoted_strings: bool) -> Result<u32, String>;
    /// Runs `sql` with `params`, a JSON array whose first element is an object of named parameters or `null`.
    /// `mode` is `exec`, `prepare`, `run` or `rows`; answers JSON.
    fn query(&self, db: u32, sql: &str, params: &str, mode: &str) -> Result<String, String>;
    fn serialize(&self, db: u32) -> Result<Vec<u8>, String>;
    fn deserialize(&self, db: u32, data: &[u8]) -> Result<(), String>;
    fn close(&self, db: u32);
}

pub type SharedMemorySqlite = Rc<dyn MemorySqlite>;

fn memory_sqlite(state: &OpState) -> Result<SharedMemorySqlite, JsErrorBox> {
    state.try_borrow::<SharedMemorySqlite>().cloned().ok_or_else(|| {
        JsErrorBox::generic("node:sqlite is available only in app isolates without a heap limit, such as the days vitest pool's")
    })
}

#[op2(fast)]
#[smi]
fn op_sqlite_open(state: &mut OpState, foreign_keys: bool, double_quoted_strings: bool) -> Result<u32, JsErrorBox> {
    memory_sqlite(state)?.open(foreign_keys, double_quoted_strings).map_err(JsErrorBox::generic)
}

#[op2]
#[string]
fn op_sqlite_query(state: &mut OpState, #[smi] db: u32, #[string] sql: &str, #[string] params: &str, #[string] mode: &str) -> Result<String, JsErrorBox> {
    memory_sqlite(state)?.query(db, sql, params, mode).map_err(JsErrorBox::generic)
}

#[op2]
#[buffer]
fn op_sqlite_serialize(state: &mut OpState, #[smi] db: u32) -> Result<Vec<u8>, JsErrorBox> {
    memory_sqlite(state)?.serialize(db).map_err(JsErrorBox::generic)
}

#[op2(fast)]
fn op_sqlite_deserialize(state: &mut OpState, #[smi] db: u32, #[buffer] data: &[u8]) -> Result<(), JsErrorBox> {
    memory_sqlite(state)?.deserialize(db, data).map_err(JsErrorBox::generic)
}

#[op2(fast)]
fn op_sqlite_close(state: &mut OpState, #[smi] db: u32) -> Result<(), JsErrorBox> {
    memory_sqlite(state)?.close(db);
    Ok(())
}

/// Where an isolate's spans and logs go: one JSON object per record, each tagged with the app and the node. The host
/// puts one in the state of every isolate when days runs with `--telemetry`.
#[derive(Clone)]
pub struct Telemetry {
    /// `"app":...,"node":...`, the fields every record starts with.
    pub tags: Arc<str>,
    pub records: tokio::sync::mpsc::Sender<String>,
}

/// Sends a span or log record, a JSON object, unless the telemetry queue is full or days runs without telemetry.
#[op2(fast)]
fn op_telemetry(state: &mut OpState, #[string] record: &str) {
    let Some(telemetry) = state.try_borrow::<Telemetry>() else { return };
    let Some(fields) = record.strip_prefix('{') else { return };
    let comma = if fields.starts_with('}') { "" } else { "," };
    // A full queue drops the record: telemetry never slows an app down or grows without bound.
    let _ = telemetry.records.try_send(format!("{{{}{comma}{fields}", telemetry.tags));
}

/// Whether the isolate's spans and logs go anywhere.
#[op2(fast)]
fn op_telemetry_enabled(state: &mut OpState) -> bool {
    state.has::<Telemetry>()
}

/// What an actor isolate asks its runtime while one of its actions runs. The host puts one in the state of every
/// actor isolate; app isolates have none.
pub trait ActorLink {
    /// Sends `body` (a JSON value) and resolves with the whole reply line.
    fn request(&self, body: String) -> Pin<Box<dyn Future<Output = Result<String, String>>>>;
}

pub type SharedActorLink = Rc<dyn ActorLink>;

#[op2]
#[string]
async fn op_actor_request(state: Rc<RefCell<OpState>>, #[string] body: String) -> Result<String, JsErrorBox> {
    let link = state.borrow().try_borrow::<SharedActorLink>().cloned();
    let link = link.ok_or_else(|| JsErrorBox::type_error("This isolate hosts no actor"))?;
    link.request(body).await.map_err(JsErrorBox::generic)
}

// Headers, Request, Response and their body mixin, copied from deno_fetch; see host/app/fetch/LICENSE. The
// extension keeps deno_fetch's name so the copied files find each other without edits.
deno_core::extension!(
    deno_fetch,
    deps = [deno_webidl, deno_web],
    lazy_loaded_js = [
        dir "host/app/fetch",
        "20_headers.js",
        "21_formdata.js",
        "22_body.js",
        "22_http_client.js",
        "23_request.js",
        "23_response.js",
    ],
);

deno_core::extension!(
    days_app,
    deps = [deno_webidl, deno_web, deno_crypto, deno_fetch],
    ops = [
        op_app_respond_head,
        op_app_respond_chunk,
        op_app_respond_end,
        op_app_respond_error,
        op_app_digest,
        op_app_asset,
        op_app_fetch_cancel_handle,
        op_app_fetch,
        op_app_body_read,
        op_app_actors_open,
        op_app_actors_sql,
        op_app_actors_close_store,
        op_app_actors_send,
        op_app_actors_receive,
        op_app_actors_close,
        op_actor_request,
        op_sqlite_open,
        op_sqlite_query,
        op_sqlite_serialize,
        op_sqlite_deserialize,
        op_sqlite_close,
        op_telemetry,
        op_telemetry_enabled,
    ],
    lazy_loaded_js = [dir "host/app", "node/vendor.js"],
    js = [dir "host/app", "globals.js"],
    state = |state| {
        state.put(Exchanges::default());
    },
);

pub fn extensions() -> Vec<deno_core::Extension> {
    vec![
        deno_webidl::deno_webidl::init(),
        deno_web::deno_web::init(
            Arc::new(deno_web::BlobStore::default()),
            None,
            false,
            deno_web::InMemoryBroadcastChannel::default(),
        ),
        deno_crypto::deno_crypto::init(None),
        deno_fetch::init(),
        days_app::init(),
    ]
}

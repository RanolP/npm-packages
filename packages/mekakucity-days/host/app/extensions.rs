//! The extensions of an app isolate. `build.rs` evaluates them into a V8 snapshot and the host starts every app
//! isolate from it, so both compile this file. The snapshot carries the extensions' JavaScript: deno_core reads
//! it from the crates' source directories, which exist only where the binary was built.

use deno_core::{
    AsyncRefCell, CancelFuture, CancelHandle, JsBuffer, OpState, RcRef, Resource, ResourceId, ToJsBuffer, op2,
};
use deno_error::JsErrorBox;
use sha2::Digest;
use std::borrow::Cow;
use std::cell::RefCell;
use std::future::Future;
use std::pin::Pin;
use std::rc::Rc;
use std::sync::Arc;

/// Bytes of response body lines that may wait to be written to the controller, across every app. A chunk takes
/// its share until the writer has written it, so an app that produces body faster than the controller reads
/// waits, and its upstream reads stop with it.
pub const CHUNK_BUDGET: usize = 1 << 20;

/// A line for the controller, with the share of `CHUNK_BUDGET` it holds until it is written.
pub type Line = (String, Option<tokio::sync::OwnedSemaphorePermit>);

/// Where app isolates send the lines for their controller. Lines other than body chunks are small and never wait,
/// so answering a message never waits on the controller.
#[derive(Clone)]
pub struct Responses {
    pub lines: tokio::sync::mpsc::UnboundedSender<Line>,
    pub budget: Arc<tokio::sync::Semaphore>,
}

impl Responses {
    pub fn send(&self, line: String) -> Result<(), tokio::sync::mpsc::error::SendError<Line>> {
        self.lines.send((line, None))
    }
}

#[op2(fast)]
fn op_app_respond(state: &mut OpState, #[string] line: &str) {
    if let Some(responses) = state.try_borrow::<Responses>() {
        let _ = responses.send(line.to_owned());
    }
}

/// Sends a body chunk line once the controller has read enough of the ones before it.
#[op2]
async fn op_app_respond_chunk(state: Rc<RefCell<OpState>>, #[string] line: String) -> Result<(), JsErrorBox> {
    let responses = state.borrow().try_borrow::<Responses>().cloned();
    let responses = responses.ok_or_else(|| JsErrorBox::generic("This isolate has no controller"))?;
    let share = line.len().clamp(1, CHUNK_BUDGET) as u32;
    let permit = responses.budget.clone().acquire_many_owned(share).await.map_err(|_| JsErrorBox::generic("The controller output is closed"))?;
    responses.lines.send((line, Some(permit))).map_err(|_| JsErrorBox::generic("The controller output is closed"))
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

/// The rest of a response body, read one chunk at a time; `None` once it ends.
pub trait FetchBody {
    fn next(&mut self) -> Pin<Box<dyn Future<Output = Result<Option<Vec<u8>>, String>> + '_>>;
}

pub struct FetchResponse {
    pub status: u16,
    pub status_text: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Box<dyn FetchBody>,
}

/// Sends an app's outbound requests. The host puts one in each app isolate's state; build.rs never fetches, so
/// it does not need the HTTP client.
pub trait Fetcher {
    fn fetch(&self, request: FetchRequest) -> Pin<Box<dyn Future<Output = Result<FetchResponse, String>>>>;
}

pub type SharedFetcher = Rc<dyn Fetcher>;

/// A response body being read. Closing it cancels the read in progress and drops the connection.
struct BodyResource {
    body: AsyncRefCell<Box<dyn FetchBody>>,
    cancel: CancelHandle,
}

impl Resource for BodyResource {
    fn name(&self) -> Cow<'_, str> {
        "appFetchBody".into()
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
    JsErrorBox::generic("The fetch was aborted")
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
    let body = state.borrow_mut().resource_table.add(BodyResource {
        body: AsyncRefCell::new(response.body),
        cancel: CancelHandle::new(),
    });
    Ok(FetchHead { status: response.status, status_text: response.status_text, url: response.url, headers: response.headers, body })
}

/// The next chunk of a response body, or `null` once it ends.
#[op2]
#[serde]
async fn op_app_fetch_read(state: Rc<RefCell<OpState>>, #[smi] rid: ResourceId) -> Result<Option<ToJsBuffer>, JsErrorBox> {
    let resource = state.borrow().resource_table.get::<BodyResource>(rid).map_err(|_| aborted())?;
    let cancel = RcRef::map(&resource, |resource| &resource.cancel);
    let mut body = RcRef::map(&resource, |resource| &resource.body).borrow_mut().await;
    let chunk = body.next().or_cancel(cancel).await.map_err(|_| aborted())?.map_err(JsErrorBox::type_error)?;
    Ok(chunk.map(Into::into))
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
    ops = [op_app_respond, op_app_respond_chunk, op_app_digest, op_app_asset, op_app_fetch_cancel_handle, op_app_fetch, op_app_fetch_read],
    js = [dir "host/app", "globals.js"],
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

//! Ops behind the Worker host: the request/response hand-off with src/worker.rs, the ASSETS binding, the outbound
//! fetch (hyper, no journal), blob parts and op_defer. They are inert in an actor isolate, which never reaches them.
use deno_core::{JsBuffer, OpState, op2, v8};
use deno_error::JsErrorBox;
use http_body_util::{BodyExt, Full};
use hyper::body::Bytes;
use serde::{Deserialize, Serialize};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::path::PathBuf;
use std::rc::Rc;
use tokio::sync::{Notify, oneshot};

pub struct WorkerRequest {
  pub method: String,
  pub url: String,
  pub headers: Vec<(String, String)>,
  pub body: Vec<u8>,
}

pub struct WorkerResponse {
  pub status: u16,
  pub status_text: String,
  pub headers: Vec<(String, String)>,
  pub body: Vec<u8>,
}

#[derive(Default, Clone)]
pub struct WorkerConfig {
  pub vars: HashMap<String, String>,
  pub assets_dir: Option<PathBuf>,
}

/// Per-isolate state of a Worker host; src/worker.rs puts it in the OpState before any request.
#[derive(Default)]
pub struct WorkerState {
  pub config: WorkerConfig,
  pub pending: HashMap<u32, WorkerRequest>,
  pub request_bodies: HashMap<u32, Vec<u8>>,
  pub replies: HashMap<u32, oneshot::Sender<Result<WorkerResponse, String>>>,
  fetch_slots: HashMap<u32, FetchSlot>,
}

/// One outbound fetch: its abort flag and, once the head is in, the response body still to be read.
struct FetchSlot {
  aborted: Rc<Cell<bool>>,
  wake: Rc<Notify>,
  body: Option<hyper::body::Incoming>,
}

fn worker(state: &mut OpState) -> &mut WorkerState {
  if !state.has::<WorkerState>() {
    state.put(WorkerState::default());
  }
  state.borrow_mut::<WorkerState>()
}

#[derive(Serialize)]
pub struct ConfigOut {
  vars: HashMap<String, String>,
  assets: bool,
}

#[op2]
#[serde]
pub fn op_k_worker_config(state: &mut OpState) -> ConfigOut {
  let config = &worker(state).config;
  ConfigOut { vars: config.vars.clone(), assets: config.assets_dir.is_some() }
}

#[derive(Serialize)]
pub struct TakeOut {
  method: String,
  url: String,
  headers: Vec<(String, String)>,
}

#[op2]
#[serde]
pub fn op_k_worker_take(state: &mut OpState, #[smi] id: u32) -> Result<TakeOut, JsErrorBox> {
  let worker = worker(state);
  let request = worker.pending.remove(&id).ok_or_else(|| JsErrorBox::generic("no such pending request"))?;
  worker.request_bodies.insert(id, request.body);
  Ok(TakeOut { method: request.method, url: request.url, headers: request.headers })
}

#[op2]
#[buffer]
pub fn op_k_worker_body(state: &mut OpState, #[smi] id: u32) -> Vec<u8> {
  worker(state).request_bodies.remove(&id).unwrap_or_default()
}

#[op2]
pub fn op_k_worker_respond(
  state: &mut OpState,
  #[smi] id: u32,
  #[smi] status: u32,
  #[string] status_text: String,
  #[serde] headers: Vec<(String, String)>,
  #[buffer] body: &[u8],
) {
  if let Some(reply) = worker(state).replies.remove(&id) {
    let _ = reply.send(Ok(WorkerResponse { status: status as u16, status_text, headers, body: body.to_vec() }));
  }
}

#[op2(fast)]
pub fn op_k_worker_fail(state: &mut OpState, #[smi] id: u32, #[string] message: String) {
  if let Some(reply) = worker(state).replies.remove(&id) {
    let _ = reply.send(Err(message));
  }
}

fn content_type(path: &std::path::Path) -> &'static str {
  match path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
    Some("html") | Some("htm") => "text/html; charset=utf-8",
    Some("js") | Some("mjs") => "text/javascript; charset=utf-8",
    Some("css") => "text/css; charset=utf-8",
    Some("json") | Some("map") => "application/json",
    Some("txt") => "text/plain; charset=utf-8",
    Some("xml") => "application/xml",
    Some("svg") => "image/svg+xml",
    Some("png") => "image/png",
    Some("jpg") | Some("jpeg") => "image/jpeg",
    Some("gif") => "image/gif",
    Some("webp") => "image/webp",
    Some("avif") => "image/avif",
    Some("ico") => "image/x-icon",
    Some("woff") => "font/woff",
    Some("woff2") => "font/woff2",
    Some("ttf") => "font/ttf",
    Some("otf") => "font/otf",
    Some("wasm") => "application/wasm",
    Some("webmanifest") => "application/manifest+json",
    Some("mp4") => "video/mp4",
    Some("webm") => "video/webm",
    Some("mp3") => "audio/mpeg",
    Some("pdf") => "application/pdf",
    _ => "application/octet-stream",
  }
}

/// The file an ASSETS request path names; a path that climbs out of the directory names nothing.
fn asset_path(state: &mut OpState, path: &str) -> Option<PathBuf> {
  let root = worker(state).config.assets_dir.clone()?;
  let mut resolved = root;
  for part in path.split('/').filter(|p| !p.is_empty()) {
    if part == ".." || part == "." || part.contains('\\') || part.contains('\0') {
      return None;
    }
    resolved.push(part);
  }
  resolved.is_file().then_some(resolved)
}

/// The Content-Type of the asset at the URL path, or "" when there is no such file.
#[op2]
#[string]
pub fn op_k_asset_stat(state: &mut OpState, #[string] path: String) -> String {
  asset_path(state, &path).map(|p| content_type(&p).to_owned()).unwrap_or_default()
}

#[op2]
#[buffer]
pub fn op_k_asset_read(state: &mut OpState, #[string] path: String) -> Result<Vec<u8>, JsErrorBox> {
  let file = asset_path(state, &path).ok_or_else(|| JsErrorBox::generic("no such asset"))?;
  std::fs::read(file).map_err(|e| JsErrorBox::generic(e.to_string()))
}

thread_local! {
  static CLIENT: RefCell<Option<crate::invocation::Client>> = const { RefCell::new(None) };
}

#[derive(Serialize)]
pub struct FetchHead {
  status: u16,
  #[serde(rename = "statusText")]
  status_text: String,
  headers: Vec<(String, String)>,
  url: String,
  redirected: bool,
}

/// Races `work` against the slot's abort flag; an abort wins even if it came first.
async fn cancellable<T>(
  aborted: &Cell<bool>,
  wake: &Notify,
  work: impl std::future::Future<Output = Result<T, JsErrorBox>>,
) -> Result<T, JsErrorBox> {
  let cancelled = async {
    loop {
      if aborted.get() {
        return;
      }
      wake.notified().await;
    }
  };
  // Biased: a set abort flag wins over a read that is ready at the same poll.
  tokio::select! {
    biased;
    _ = cancelled => Err(JsErrorBox::generic("fetch aborted")),
    result = work => result,
  }
}

/// An outbound fetch for the Worker host: redirects handled by hand (up to 20), nothing journaled.
/// `id` names the fetch for op_k_wfetch_abort / _read / _close; the body is read separately, as a stream.
#[op2]
#[serde]
pub async fn op_k_wfetch(
  state: Rc<RefCell<OpState>>,
  #[string] method: String,
  #[string] url: String,
  #[serde] headers: Vec<(String, String)>,
  #[buffer] body: JsBuffer,
  #[string] redirect: String,
  #[smi] id: u32,
) -> Result<FetchHead, JsErrorBox> {
  let (aborted, wake) = (Rc::new(Cell::new(false)), Rc::new(Notify::new()));
  worker(&mut state.borrow_mut()).fetch_slots.insert(id, FetchSlot { aborted: aborted.clone(), wake: wake.clone(), body: None });
  let result = cancellable(&aborted, &wake, wfetch_head(state.clone(), method, url, headers, body.to_vec(), redirect, id)).await;
  if result.is_err() {
    worker(&mut state.borrow_mut()).fetch_slots.remove(&id);
  }
  result
}

async fn wfetch_head(
  state: Rc<RefCell<OpState>>,
  method: String,
  url: String,
  headers: Vec<(String, String)>,
  body: Vec<u8>,
  redirect: String,
  id: u32,
) -> Result<FetchHead, JsErrorBox> {
  let manual_redirect = redirect == "manual";
  // Output gate: commit DO storage before the request leaves the isolate.
  crate::durable::commit_before_egress(&state.borrow())?;
  let client = CLIENT.with(|cell| cell.borrow_mut().get_or_insert_with(crate::invocation::new_client).clone());
  let mut method = hyper::Method::from_bytes(method.as_bytes()).map_err(|e| JsErrorBox::type_error(e.to_string()))?;
  let mut current = url::Url::parse(&url).map_err(|e| JsErrorBox::type_error(format!("invalid url {url}: {e}")))?;
  let mut headers = headers;
  let mut body = Bytes::from(body);
  let mut redirected = false;
  for _ in 0..=20 {
    let mut builder = hyper::Request::builder().method(method.clone()).uri(current.as_str());
    let mut has_encoding = false;
    for (key, value) in &headers {
      if key.eq_ignore_ascii_case("accept-encoding") {
        has_encoding = true;
        continue;
      }
      builder = builder.header(key.as_str(), value.as_str());
    }
    let _ = has_encoding;
    // The client does not decompress, so the origin is asked for the bytes as they are.
    builder = builder.header("accept-encoding", "identity");
    let request = builder.body(Full::new(body.clone())).map_err(|e| JsErrorBox::type_error(e.to_string()))?;
    let response = client.request(request).await.map_err(|e| JsErrorBox::generic(format!("fetch failed: {e}")))?;
    let status = response.status();
    if matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) && !manual_redirect {
      // Error mode rejects on the redirect status itself, whether or not a Location came with it.
      if redirect == "error" {
        return Err(JsErrorBox::type_error("fetch: redirect not allowed"));
      }
      if let Some(location) = response.headers().get("location").and_then(|v| v.to_str().ok()) {
        let next = current.join(location).map_err(|e| JsErrorBox::type_error(e.to_string()))?;
        let to_get = status.as_u16() == 303 || (matches!(status.as_u16(), 301 | 302) && method == hyper::Method::POST);
        if to_get && method != hyper::Method::HEAD {
          method = hyper::Method::GET;
        }
        if to_get {
          body = Bytes::new();
          headers.retain(|(k, _)| !k.to_ascii_lowercase().starts_with("content-"));
        }
        if next.origin() != current.origin() {
          headers.retain(|(k, _)| !k.eq_ignore_ascii_case("authorization") && !k.eq_ignore_ascii_case("cookie"));
        }
        current = next;
        redirected = true;
        continue;
      }
    }
    let out_headers: Vec<(String, String)> = response
      .headers()
      .iter()
      .map(|(k, v)| (k.as_str().to_owned(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
      .collect();
    let status_text = status.canonical_reason().unwrap_or("").to_owned();
    {
      let mut guard = state.borrow_mut();
      let slots = &mut worker(&mut guard).fetch_slots;
      if let Some(slot) = slots.get_mut(&id) {
        slot.body = Some(response.into_body());
      }
    }
    return Ok(FetchHead { status: status.as_u16(), status_text, headers: out_headers, url: current.to_string(), redirected });
  }
  Err(JsErrorBox::type_error("fetch failed: too many redirects"))
}

/// The next chunk of a fetch body; an empty buffer is the end. An abort rejects the read.
#[op2]
#[buffer]
pub async fn op_k_wfetch_read(state: Rc<RefCell<OpState>>, #[smi] id: u32) -> Result<Vec<u8>, JsErrorBox> {
  let taken = worker(&mut state.borrow_mut()).fetch_slots.get_mut(&id).map(|slot| (slot.aborted.clone(), slot.wake.clone(), slot.body.take()));
  let Some((aborted, wake, Some(mut body))) = taken else {
    return Err(JsErrorBox::generic("fetch body was released"));
  };
  let next = cancellable(&aborted, &wake, async {
    loop {
      match body.frame().await {
        None => return Ok(None),
        Some(Err(e)) => return Err(JsErrorBox::generic(format!("fetch body failed: {e}"))),
        Some(Ok(frame)) => {
          if let Ok(data) = frame.into_data() {
            if !data.is_empty() {
              return Ok(Some(data));
            }
          }
        }
      }
    }
  })
  .await;
  let mut state = state.borrow_mut();
  let slots = &mut worker(&mut state).fetch_slots;
  match next {
    Ok(Some(data)) => {
      if let Some(slot) = slots.get_mut(&id) {
        slot.body = Some(body);
      }
      Ok(data.to_vec())
    }
    Ok(None) => {
      slots.remove(&id);
      Ok(Vec::new())
    }
    Err(e) => {
      slots.remove(&id);
      Err(e)
    }
  }
}

/// Aborts the fetch: a pending head or body read rejects, and later reads do too.
#[op2(fast)]
pub fn op_k_wfetch_abort(state: &mut OpState, #[smi] id: u32) {
  if let Some(slot) = worker(state).fetch_slots.get(&id) {
    slot.aborted.set(true);
    slot.wake.notify_one();
  }
}

/// Releases a fetch and drops its connection.
#[op2(fast)]
pub fn op_k_wfetch_close(state: &mut OpState, #[smi] id: u32) {
  // Stateful Actor: a read still pending on this body owns the connection; signal it to stop before the slot goes.
  if let Some(slot) = worker(state).fetch_slots.remove(&id) {
    slot.aborted.set(true);
    slot.wake.notify_one();
  }
}

/// Resolves on the next turn of the event loop; web timers and channels defer their callbacks through it.
#[op2]
pub async fn op_defer() {}

struct Part {
  data: Rc<Vec<u8>>,
  start: usize,
  len: usize,
}

#[derive(Default)]
pub struct BlobParts {
  next: u64,
  parts: HashMap<String, Part>,
}

fn blobs(state: &mut OpState) -> &mut BlobParts {
  if !state.has::<BlobParts>() {
    state.put(BlobParts::default());
  }
  state.borrow_mut::<BlobParts>()
}

fn add_part(parts: &mut BlobParts, part: Part) -> String {
  parts.next += 1;
  let id = format!("blob-part-{}", parts.next);
  parts.parts.insert(id.clone(), part);
  id
}

#[op2]
#[string]
pub fn op_blob_create_part(state: &mut OpState, #[buffer] data: JsBuffer) -> String {
  let len = data.len();
  add_part(blobs(state), Part { data: Rc::new(data.to_vec()), start: 0, len })
}

#[derive(Deserialize)]
pub struct SliceOptions {
  start: usize,
  len: usize,
}

#[op2]
#[string]
pub fn op_blob_slice_part(state: &mut OpState, #[string] id: String, #[serde] options: SliceOptions) -> Result<String, JsErrorBox> {
  let parts = blobs(state);
  let part = parts.parts.get(&id).ok_or_else(|| JsErrorBox::type_error("blob part not found"))?;
  if options.start + options.len > part.len {
    return Err(JsErrorBox::type_error("blob slice out of range"));
  }
  let slice = Part { data: part.data.clone(), start: part.start + options.start, len: options.len };
  Ok(add_part(parts, slice))
}

#[op2]
#[buffer]
pub async fn op_blob_read_part(state: Rc<RefCell<OpState>>, #[string] id: String) -> Result<Vec<u8>, JsErrorBox> {
  let mut state = state.borrow_mut();
  let part = blobs(&mut state).parts.get(&id).ok_or_else(|| JsErrorBox::type_error("blob part not found"))?;
  Ok(part.data[part.start..part.start + part.len].to_vec())
}

#[derive(Serialize)]
pub struct ClonedPart {
  uuid: String,
  size: usize,
}

#[op2]
#[serde]
pub fn op_blob_clone_part(state: &mut OpState, #[string] id: String) -> Result<ClonedPart, JsErrorBox> {
  let parts = blobs(state);
  let part = parts.parts.get(&id).ok_or_else(|| JsErrorBox::type_error("blob part not found"))?;
  let copy = Part { data: part.data.clone(), start: part.start, len: part.len };
  let size = copy.len;
  Ok(ClonedPart { uuid: add_part(parts, copy), size })
}

#[op2(fast)]
pub fn op_blob_remove_part(state: &mut OpState, #[string] id: &str) {
  blobs(state).parts.remove(id);
}

// deno_fetch's serve fast path: katsudou has no native response, so the JS falls back to its own headers (null native).
#[op2]
#[smi]
pub fn op_http_new_response_native_headers(_body: v8::Local<v8::Value>, #[smi] _status: u32, _headers: v8::Local<v8::Value>) -> Option<u32> {
  None
}

#[op2(fast)]
pub fn op_http_drop_response_native(#[smi] _native: u32) {}

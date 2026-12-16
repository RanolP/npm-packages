//! The extensions of an app isolate. `build.rs` evaluates them into a V8 snapshot and the host starts every app
//! isolate from it, so both compile this file. The snapshot carries the extensions' JavaScript: deno_core reads
//! it from the crates' source directories, which exist only where the binary was built.

use deno_core::{JsBuffer, OpState, ToJsBuffer, op2};
use deno_error::JsErrorBox;
use sha2::Digest;
use std::cell::RefCell;
use std::future::Future;
use std::pin::Pin;
use std::rc::Rc;
use std::sync::Arc;

/// Where `op_app_respond` sends the lines an app isolate writes back to its controller.
pub type Responses = tokio::sync::mpsc::UnboundedSender<String>;

#[op2(fast)]
fn op_app_respond(state: &mut OpState, #[string] line: &str) {
    if let Some(responses) = state.try_borrow::<Responses>() {
        let _ = responses.send(line.to_owned());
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

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchResponse {
    pub status: u16,
    pub status_text: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: ToJsBuffer,
}

/// Sends an app's outbound requests. The host puts one in each app isolate's state; build.rs never fetches, so
/// it does not need the HTTP client.
pub trait Fetcher {
    fn fetch(&self, request: FetchRequest) -> Pin<Box<dyn Future<Output = Result<FetchResponse, String>>>>;
}

pub type SharedFetcher = Rc<dyn Fetcher>;

#[op2]
#[serde]
async fn op_app_fetch(state: Rc<RefCell<OpState>>, #[serde] request: FetchRequest) -> Result<FetchResponse, JsErrorBox> {
    let fetcher = state.borrow().try_borrow::<SharedFetcher>().cloned();
    let fetcher = fetcher.ok_or_else(|| JsErrorBox::type_error("This isolate cannot fetch"))?;
    fetcher.fetch(request).await.map_err(JsErrorBox::type_error)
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
    ops = [op_app_respond, op_app_digest, op_app_asset, op_app_fetch],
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

use crate::AnyError;
use crate::host::{Host, JsonResponse};
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use axum::routing::{get, post};
use std::collections::HashMap;
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use hyper_util::server::conn::auto::Builder;
use hyper_util::service::TowerToHyperService;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;

pub(crate) async fn serve(address: SocketAddr, host: Arc<Host>) -> Result<(), AnyError> {
    let listener = TcpListener::bind(address).await?;
    println!("katsudou listening on {}", listener.local_addr()?);
    let router = Router::new()
        .route(
            "/apps/{app}/_actors/{actor_type}/{id}/{action}",
            post(invoke),
        )
        .route("/_debug/actors", get(live_actors))
        .route("/_debug/stats", get(stats))
        .route("/_katsudou/invocations", get(invocations_by_key))
        .route("/_katsudou/invocations/{id}", get(invocation))
        .route("/_katsudou/invocations/{id}/retry", post(retry))
        .with_state(host);

    loop {
        match listener.accept().await {
            Ok((stream, peer)) => {
                let service = TowerToHyperService::new(router.clone());
                tokio::spawn(async move {
                    let mut builder = Builder::new(TokioExecutor::new());
                    // Bound idle clients so unfinished headers cannot retain a task forever.
                    builder
                        .http1()
                        .half_close(true)
                        .timer(TokioTimer::new())
                        .header_read_timeout(Duration::from_secs(10));
                    if let Err(error) = builder
                        .serve_connection(TokioIo::new(stream), service)
                        .await
                    {
                        eprintln!("connection {peer} error: {error}");
                    }
                });
            }
            Err(error) => eprintln!("accept error: {error}"),
        }
    }
}

async fn live_actors(State(host): State<Arc<Host>>) -> Json<serde_json::Value> {
    Json(host.live_actors().await)
}

async fn stats() -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "nativeRuns": crate::napi::call::NATIVE_RUNS.load(std::sync::atomic::Ordering::Relaxed),
        "durableCommits": crate::intent::DURABLE_COMMITS.load(std::sync::atomic::Ordering::Relaxed),
    }))
}

fn respond((status, body, invocation_id): JsonResponse) -> Response {
    let mut response = (status, body).into_response();
    if let Some(id) = invocation_id.and_then(|id| HeaderValue::from_str(&id).ok()) {
        response.headers_mut().insert("katsudou-invocation", id);
    }
    response
}

fn lookup(found: Result<Option<crate::intent::Invocation>, AnyError>) -> Response {
    match found {
        Ok(Some(invocation)) => Json(invocation.to_json()).into_response(),
        Ok(None) => (StatusCode::NOT_FOUND, Json(serde_json::json!({ "error": "unknown invocation" }))).into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": "intent.db read failed", "message": error.to_string() })),
        )
            .into_response(),
    }
}

async fn invocation(State(host): State<Arc<Host>>, Path(id): Path<String>) -> Response {
    lookup(host.invocation(&id))
}

async fn invocations_by_key(
    State(host): State<Arc<Host>>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    match query.get("idempotencyKey") {
        Some(key) => lookup(host.invocation_by_key(key)),
        None => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "idempotencyKey query parameter is required" })),
        )
            .into_response(),
    }
}

async fn retry(State(host): State<Arc<Host>>, Path(id): Path<String>) -> Response {
    respond(host.retry(&id).await)
}

async fn invoke(
    State(host): State<Arc<Host>>,
    Path((app_id, actor_type, actor_id, action)): Path<(String, String, String, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let key = headers
        .get("idempotency-key")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    // The URL-to-actor/action mapping is undecided; this route shape is temporary.
    respond(host.route(&app_id, &actor_type, &actor_id, &action, &body, key).await)
}

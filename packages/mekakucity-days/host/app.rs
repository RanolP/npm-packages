//! `days --apps <config.json>` serves many Worker-style app bundles from one process, on the TCP address `listen`
//! and the admin Unix socket `admin` that the config file names.
//! Each deployed app version runs in its own isolate on its own thread.
//!
//! The app port and the admin socket both speak HTTP/1.1 and HTTP/2 without TLS (h2c).
//!
//! - The app port sends `/apps/<name>/...` to app `<name>`, with the URL unchanged. Bodies stream both ways, and
//!   the connection's (HTTP/1.1) or stream's (HTTP/2) flow control holds an app to the pace its client reads. A
//!   client that goes away aborts its request's `signal`.
//! - The admin socket, readable only by its owner, manages apps:
//!   - `PUT /apps/<name>` with `{"dir": DIR, "env": {...}}` loads `DIR/index.js` (assets in `DIR/assets`) and
//!     answers once it loaded. A redeploy keeps the running version serving until the new one loads, and keeps it
//!     when the new one fails. Requests sent before an app's first version loads wait for it.
//!   - With `"state": FILE`, the app also runs the actors of `DIR/actors.js`, each in its own isolate, and keeps
//!     them in the SQLite file FILE. One version at a time holds FILE: a new version opens it once the version it
//!     replaces finished its running actions and closed it.
//!   - `DELETE /apps/<name>` removes the app; requests in flight finish.
//!   - `GET /apps` lists the deployed apps.
//!
//!   - `"limits": {"heapMb": N, "blockMs": N}` lets the app's isolates, its actors' included, use at most N MiB of
//!     memory, ArrayBuffers included, and run JavaScript for at most N ms of CPU time without awaiting. They default to Workers' 128 MiB and 30 s;
//!     `null` turns one off. An app isolate that goes over is dropped,
//!     its requests in flight fail, and a fresh version of the same deploy replaces it; requests wait for that one.
//!     A version that stops again within a minute of the last stop starts after a delay that doubles from 1 s up
//!     to 60 s; requests meanwhile get 503 with `Retry-After`.
//!     An actor isolate that goes over is dropped and its running action fails; the actor starts again from its
//!     last commit in a fresh isolate.
//!
//!   - `"actors": {"fetchRetry": {"retries": N, "network": BOOL, "statuses": [N...]}}` sets how the fetch calls
//!     of the actors' delivery and timer runs retry, as `@mekakucity/days`' `FetchRetry` describes.
//!
//!   - `"outbound": [{"origin": "https://host:port", "headers": {...}}]` gives the app an identity: days adds those
//!     headers to the app's requests to exactly that origin, over any the app set, and the app never sees them.
//!     A redirect to another origin drops them. `PUT /apps/<name>/outbound` with the array replaces them in the
//!     running version, without reloading it, and in the deployments file.
//!
//! On SIGTERM or Ctrl-C, days stops accepting connections and answers 503 to new requests on open ones, lets
//! the requests in flight finish and the apps' actors finish their running actions, sends the rest of their
//! responses to clients still reading them, then exits. With
//! `drainTimeoutMs`, it exits after that long even if some have not finished; they are cut off as by a
//! kill.
//!
//! With `deployments: FILE`, days keeps every deploy that loaded, and not removed since, in FILE (mode 0600, since
//! it holds the apps' `env`). A days started on the same FILE deploys them again: requests wait for them as for a
//! first deploy. An app whose deploy fails then stays in FILE for the next start.
//!
//! Isolates, the actor isolates of `host/main.rs` included, start from a snapshot of deno's web APIs and the Node
//! and `cloudflare:workers` shims in `host/app/globals.js`, which build.rs makes.

pub(crate) mod extensions;

use deno_core::{
    JsRuntime, ModuleLoadOptions, ModuleLoadReferrer, ModuleLoadResponse, ModuleLoader, ModuleResolveResponse,
    ModuleSource, ModuleSourceCode, ModuleSpecifier, ModuleType, PollEventLoopOptions,
    ResolutionKind, RuntimeOptions, resolve_import, v8,
};
use deno_error::JsErrorBox;
use crate::limits::{Guard, Limits};
use crate::outbound::{Identity, Outbound, origin_of};
use extensions::Reply;
use http_body_util::BodyExt;
use hyper::body::{Body, Bytes, Frame, Incoming};
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::graceful::GracefulShutdown;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::HashMap;
use std::convert::Infallible;
use std::error::Error;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::rc::Rc;
use std::sync::{Arc, LazyLock, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::net::UnixListener;
use tokio::sync::{mpsc, oneshot};

/// deno's web APIs and the shims of `host/app/globals.js`, which every isolate, app and actor alike, starts from.
pub(crate) static SNAPSHOT: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/app.snapshot"));

/// The Node built-ins of every isolate, by name without `node:`, and the names each exports beyond `default`. A name
/// that starts with `node:`, such as `node:sqlite`, has no unprefixed form, as in Node. The bundlers read the file too.
static NODE_BUILTINS: LazyLock<HashMap<String, Vec<String>>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../src/isolate/node-builtins.json")).expect("src/isolate/node-builtins.json")
});

/// The shim `specifier` imports from `__daysApp.modules`, if it names a built-in: `node:<name>` or `cloudflare:workers`.
fn builtin(specifier: &str) -> Option<String> {
    // `__daysApp.modules` names Node's built-ins with `node:`, so `path` loads as `node:path`.
    if specifier == "cloudflare:workers" || (specifier.starts_with("node:") && NODE_BUILTINS.contains_key(specifier)) {
        return Some(specifier.to_owned());
    }
    let name = specifier.strip_prefix("node:").unwrap_or(specifier);
    NODE_BUILTINS.contains_key(name).then(|| format!("node:{name}"))
}

/// Export names of each shim, beyond `default`.
fn exports_of(builtin: &str) -> Vec<String> {
    if builtin == "cloudflare:workers" {
        return vec!["env".to_owned(), "WorkerEntrypoint".to_owned()];
    }
    let name = builtin.strip_prefix("node:").unwrap_or(builtin);
    NODE_BUILTINS.get(name).or_else(|| NODE_BUILTINS.get(builtin)).cloned().unwrap_or_default()
}

/// Loads the bundle's files from disk and the built-ins from `__daysApp.modules`.
struct Loader;

impl ModuleLoader for Loader {
    fn resolve(&self, specifier: &str, referrer: &str, _kind: ResolutionKind) -> ModuleResolveResponse {
        if let Some(builtin) = builtin(specifier) {
            return ModuleSpecifier::parse(&format!("days:{builtin}")).map_err(JsErrorBox::from_err);
        }
        resolve_import(specifier, referrer).map_err(JsErrorBox::from_err)
    }

    fn load(
        &self,
        specifier: &ModuleSpecifier,
        _referrer: Option<&ModuleLoadReferrer>,
        _options: ModuleLoadOptions,
    ) -> ModuleLoadResponse {
        let code = match specifier.scheme() {
            "days" => {
                let builtin = specifier.path();
                let source = serde_json::to_string(builtin).expect("a string encodes");
                let mut code = format!("const m = globalThis.__daysApp.modules[{source}];\nexport default m;\n");
                for name in exports_of(builtin) {
                    code.push_str(&format!("export const {name} = m.{name};\n"));
                }
                Ok(code)
            }
            "file" => specifier
                .to_file_path()
                .map_err(|()| JsErrorBox::generic(format!("Not a file: {specifier}")))
                .and_then(|path| std::fs::read_to_string(&path).map_err(|error| JsErrorBox::generic(format!("{specifier}: {error}")))),
            _ => Err(JsErrorBox::generic(format!("App isolates cannot import {specifier}"))),
        };
        ModuleLoadResponse::Sync(code.map(|code| {
            ModuleSource::new(ModuleType::JavaScript, ModuleSourceCode::String(code.into()), specifier, None)
        }))
    }
}

/// reqwest's Display leaves out the cause, such as a refused connection.
fn describe(error: reqwest::Error) -> String {
    let mut message = error.to_string();
    let mut source = std::error::Error::source(&error);
    while let Some(cause) = source {
        message.push_str(&format!(": {cause}"));
        source = cause.source();
    }
    message
}

/// A response body as reqwest receives it. Dropping it drops the connection.
struct HttpBody(reqwest::Response);

impl extensions::BodySource for HttpBody {
    fn next(&mut self) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Option<Vec<u8>>, String>> + '_>> {
        Box::pin(async move { Ok(self.0.chunk().await.map_err(describe)?.map(|chunk| chunk.to_vec())) })
    }
}

/// Sends an app's outbound `fetch` calls with reqwest, carrying the app's identity. Each app thread has its own
/// client, because a client's pooled connections belong to the tokio runtime that opened them.
struct Http {
    client: reqwest::Client,
    identity: Identity,
}

/// The `fetch` of an isolate of an app with `identity`. Every isolate needs its own: see [`Http`].
pub(crate) fn fetcher(identity: Identity) -> Result<extensions::SharedFetcher, reqwest::Error> {
    let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build()?;
    Ok(Rc::new(Http { client, identity }))
}

/// The most redirects a request follows, as reqwest's default.
const MAX_REDIRECTS: usize = 10;

impl extensions::Fetcher for Http {
    fn fetch(
        &self,
        request: extensions::FetchRequest,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<extensions::FetchResponse, String>>>> {
        use reqwest::header::{self, HeaderMap, HeaderName, HeaderValue};
        let client = self.client.clone();
        let identity = self.identity.clone();
        Box::pin(async move {
            let mut method = reqwest::Method::from_bytes(request.method.as_bytes()).map_err(|error| error.to_string())?;
            let mut url = reqwest::Url::parse(&request.url).map_err(|error| error.to_string())?;
            let mut headers = HeaderMap::new();
            for (name, value) in &request.headers {
                let name = HeaderName::from_bytes(name.as_bytes()).map_err(|error| error.to_string())?;
                headers.append(name, HeaderValue::from_str(value).map_err(|error| error.to_string())?);
            }
            let mut body = request.body.map(|body| body.to_vec());
            // Redirects are followed here, not by reqwest, so each hop carries the identity of its own origin only.
            let mut hops = 0;
            let response = loop {
                let mut sent = headers.clone();
                for (name, value) in identity.headers_for(&url).iter().flatten() {
                    sent.insert(name.clone(), value.clone());
                }
                let mut builder = client.request(method.clone(), url.clone()).headers(sent);
                if let Some(body) = &body {
                    builder = builder.body(body.clone());
                }
                let response = builder.send().await.map_err(describe)?;
                let status = response.status().as_u16();
                let next = response.headers().get(header::LOCATION).and_then(|location| location.to_str().ok()).and_then(|location| url.join(location).ok());
                let Some(next) = next.filter(|_| matches!(status, 301 | 302 | 303 | 307 | 308)) else { break response };
                hops += 1;
                if hops > MAX_REDIRECTS {
                    return Err(format!("{} redirected more than {MAX_REDIRECTS} times", request.url));
                }
                if (status == 303 && method != reqwest::Method::HEAD) || (matches!(status, 301 | 302) && method == reqwest::Method::POST) {
                    method = reqwest::Method::GET;
                    body = None;
                    headers.remove(header::CONTENT_TYPE);
                    headers.remove(header::CONTENT_LENGTH);
                }
                // As browsers and reqwest do, credentials the app set do not follow it to another origin.
                if origin_of(&next) != origin_of(&url) {
                    for name in [header::AUTHORIZATION, header::COOKIE, header::PROXY_AUTHORIZATION] {
                        headers.remove(name);
                    }
                }
                url = next;
            };
            let status = response.status();
            let headers = response
                .headers()
                .iter()
                .map(|(name, value)| (name.to_string(), String::from_utf8_lossy(value.as_bytes()).into_owned()))
                .collect();
            Ok(extensions::FetchResponse {
                status: status.as_u16(),
                status_text: status.canonical_reason().unwrap_or("").to_owned(),
                url: response.url().to_string(),
                headers,
                body: Box::new(HttpBody(response)),
            })
        })
    }
}

/// The SQLite database of an app's actors, and the lock that keeps every other writer out of it. Node's
/// `SqliteStore` takes the same lock, on `<file>.lock`, so readers such as Litestream can still read the database.
struct StateFile {
    db: rusqlite::Connection,
    _lock: rusqlite::Connection,
}

/// Takes the lock on `path`, or answers `None` while another connection, in this process or another, holds it.
fn take_lock(path: &Path) -> Result<Option<rusqlite::Connection>, String> {
    let lock = rusqlite::Connection::open(path).map_err(|error| error.to_string())?;
    lock.busy_timeout(Duration::ZERO).map_err(|error| error.to_string())?;
    lock.query_row("PRAGMA locking_mode = EXCLUSIVE", [], |_| Ok(())).map_err(|error| error.to_string())?;
    match lock.execute_batch("BEGIN EXCLUSIVE") {
        Ok(()) => Ok(Some(lock)),
        Err(rusqlite::Error::SqliteFailure(error, _))
            if matches!(error.code, rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked) =>
        {
            Ok(None)
        }
        Err(error) => Err(error.to_string()),
    }
}

/// The actors of an app version: the isolates of `bundle`, and the state file their core in the app isolate keeps.
struct AppActors {
    bundle: PathBuf,
    limits: Limits,
    isolates: crate::Isolates,
    boot: crate::Boot,
    state: PathBuf,
    file: RefCell<Option<StateFile>>,
    actors: RefCell<Option<crate::Actors>>,
    lines: Rc<tokio::sync::Mutex<Option<mpsc::UnboundedReceiver<String>>>>,
}

impl extensions::ActorHost for AppActors {
    fn open(&self) -> Pin<Box<dyn Future<Output = Result<(), String>> + '_>> {
        Box::pin(async move {
            if self.file.borrow().is_some() {
                return Ok(());
            }
            let lock_path = PathBuf::from(format!("{}.lock", self.state.display()));
            // The version this one replaces holds the file until its running actions end.
            let lock = loop {
                if let Some(lock) = take_lock(&lock_path)? {
                    break lock;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            };
            let error = |error: rusqlite::Error| format!("{}: {error}", self.state.display());
            let db = rusqlite::Connection::open(&self.state).map_err(error)?;
            db.busy_timeout(Duration::from_secs(5)).map_err(error)?;
            db.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(())).map_err(error)?;
            db.execute_batch("PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;").map_err(error)?;
            let (output, lines) = mpsc::unbounded_channel();
            let actors = crate::Actors::start(&self.bundle.to_string_lossy(), false, output, self.boot.clone(), self.limits, self.isolates.clone()).map_err(|error| error.to_string())?;
            *self.lines.lock().await = Some(lines);
            *self.file.borrow_mut() = Some(StateFile { db, _lock: lock });
            *self.actors.borrow_mut() = Some(actors);
            Ok(())
        })
    }

    fn sql(&self, sql: &str, params: &str, mode: &str) -> Result<String, String> {
        use rusqlite::types::{Value as SqlValue, ValueRef};
        let file = self.file.borrow();
        let db = &file.as_ref().ok_or("The app's state file is closed")?.db;
        let error = |error: rusqlite::Error| error.to_string();
        if mode == "exec" {
            db.execute_batch(sql).map_err(error)?;
            return Ok("null".to_owned());
        }
        let params = serde_json::from_str::<Vec<Value>>(params)
            .map_err(|error| error.to_string())?
            .into_iter()
            .map(|param| match param {
                Value::Null => Ok(SqlValue::Null),
                Value::String(text) => Ok(SqlValue::Text(text)),
                Value::Number(number) => Ok(number.as_i64().map_or_else(|| SqlValue::Real(number.as_f64().unwrap_or(f64::NAN)), SqlValue::Integer)),
                other => Err(format!("SQL cannot bind {other}")),
            })
            .collect::<Result<Vec<_>, String>>()?;
        let mut statement = db.prepare_cached(sql).map_err(error)?;
        let columns: Vec<String> = statement.column_names().into_iter().map(str::to_owned).collect();
        let mut rows = statement.query(rusqlite::params_from_iter(params)).map_err(error)?;
        let mut found = Vec::new();
        // `run` steps the statement to its end; `get` stops at the first row, by which time SQLite made every change.
        while let Some(row) = rows.next().map_err(error)? {
            let mut object = serde_json::Map::new();
            for (index, name) in columns.iter().enumerate() {
                let value = match row.get_ref(index).map_err(error)? {
                    ValueRef::Null => Value::Null,
                    ValueRef::Integer(integer) => json!(integer),
                    ValueRef::Real(real) => json!(real),
                    ValueRef::Text(text) => Value::String(String::from_utf8_lossy(text).into_owned()),
                    ValueRef::Blob(blob) => json!(blob),
                };
                object.insert(name.clone(), value);
            }
            found.push(Value::Object(object));
            if mode == "get" {
                break;
            }
        }
        Ok(match mode {
            "get" => found.into_iter().next().unwrap_or(Value::Null),
            "all" => Value::Array(found),
            _ => Value::Null,
        }
        .to_string())
    }

    fn close_store(&self) {
        self.file.borrow_mut().take();
    }

    fn send(&self, line: String) -> Result<(), String> {
        let mut actors = self.actors.borrow_mut();
        actors.as_mut().ok_or("The app's actors are closed")?.line(line).map_err(|error| error.to_string())
    }

    fn receive(&self) -> Pin<Box<dyn Future<Output = Option<String>>>> {
        let lines = self.lines.clone();
        Box::pin(async move { lines.lock().await.as_mut()?.recv().await })
    }

    fn close_actors(&self) {
        // Their threads stop once their commands close, and with them the last senders of `lines`.
        self.actors.borrow_mut().take();
    }
}

/// The in-memory databases that `node:sqlite` opened in an app isolate, by id.
#[derive(Default)]
struct MemoryDatabases {
    databases: RefCell<HashMap<u32, rusqlite::Connection>>,
    next: std::cell::Cell<u32>,
}

/// The largest integer a JavaScript number holds exactly.
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

fn sql_error(error: rusqlite::Error) -> String {
    error.to_string()
}

/// A parameter as Node's `node:sqlite` binds it: a number as a real, `{"i": "..."}` (a BigInt) as an integer,
/// `{"f": "..."}` as a number JSON cannot hold, and an array of bytes as a blob.
fn sql_param(value: Value) -> Result<rusqlite::types::Value, String> {
    use rusqlite::types::Value as SqlValue;
    let unbindable = || "Provided value cannot be bound to SQLite parameter".to_owned();
    match value {
        Value::Null => Ok(SqlValue::Null),
        Value::Number(number) => Ok(SqlValue::Real(number.as_f64().unwrap_or(f64::NAN))),
        Value::String(text) => Ok(SqlValue::Text(text)),
        Value::Array(bytes) => bytes
            .into_iter()
            .map(|byte| byte.as_u64().and_then(|byte| u8::try_from(byte).ok()).ok_or_else(unbindable))
            .collect::<Result<Vec<u8>, String>>()
            .map(SqlValue::Blob),
        Value::Object(tagged) => match (tagged.get("i"), tagged.get("f")) {
            (Some(Value::String(integer)), _) => {
                integer.parse().map(SqlValue::Integer).map_err(|_| "BigInt value is too large to bind".to_owned())
            }
            (_, Some(Value::String(real))) => real.parse().map(SqlValue::Real).map_err(|_| unbindable()),
            _ => Err(unbindable()),
        },
        Value::Bool(_) => Err(unbindable()),
    }
}

/// A column value as `node:sqlite` reads it, in the encoding of `sql_param`.
fn js_value(value: rusqlite::types::ValueRef<'_>) -> Result<Value, String> {
    use rusqlite::types::ValueRef;
    Ok(match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(integer) if integer.unsigned_abs() <= MAX_SAFE_INTEGER => json!(integer),
        ValueRef::Integer(integer) => return Err(format!("Value is too large to be represented as a JavaScript number: {integer}")),
        ValueRef::Real(real) if real.is_finite() => json!(real),
        ValueRef::Real(real) => json!({ "f": if real.is_nan() { "NaN" } else if real > 0.0 { "Infinity" } else { "-Infinity" } }),
        ValueRef::Text(text) => Value::String(String::from_utf8_lossy(text).into_owned()),
        ValueRef::Blob(blob) => json!(blob),
    })
}

impl extensions::MemorySqlite for MemoryDatabases {
    fn open(&self, foreign_keys: bool, double_quoted_strings: bool) -> Result<u32, String> {
        use rusqlite::config::DbConfig;
        let db = rusqlite::Connection::open_in_memory().map_err(sql_error)?;
        db.set_db_config(DbConfig::SQLITE_DBCONFIG_ENABLE_FKEY, foreign_keys).map_err(sql_error)?;
        db.set_db_config(DbConfig::SQLITE_DBCONFIG_DQS_DML, double_quoted_strings).map_err(sql_error)?;
        db.set_db_config(DbConfig::SQLITE_DBCONFIG_DQS_DDL, double_quoted_strings).map_err(sql_error)?;
        let id = self.next.get();
        self.next.set(id + 1);
        self.databases.borrow_mut().insert(id, db);
        Ok(id)
    }

    fn query(&self, db: u32, sql: &str, params: &str, mode: &str) -> Result<String, String> {
        let databases = self.databases.borrow();
        let db = databases.get(&db).ok_or("database is not open")?;
        if mode == "exec" {
            db.execute_batch(sql).map_err(sql_error)?;
            return Ok("null".to_owned());
        }
        let mut statement = db.prepare_cached(sql).map_err(sql_error)?;
        if mode == "prepare" {
            return Ok("null".to_owned());
        }
        statement.clear_bindings();
        let mut params = serde_json::from_str::<Vec<Value>>(params).map_err(|error| error.to_string())?.into_iter();
        // As Node: a named parameter may leave out its prefix, and the rest bind to the unnamed `?`s in order.
        if let Some(Value::Object(named)) = params.next() {
            for (name, value) in named {
                let index = std::iter::once(name.clone())
                    .chain([":", "$", "@"].map(|prefix| format!("{prefix}{name}")))
                    .find_map(|candidate| statement.parameter_index(&candidate).ok().flatten())
                    .ok_or_else(|| format!("Unknown named parameter '{name}'"))?;
                statement.raw_bind_parameter(index, sql_param(value)?).map_err(sql_error)?;
            }
        }
        let mut index = 1;
        for value in params {
            while statement.parameter_name(index).is_some() {
                index += 1;
            }
            if index > statement.parameter_count() {
                return Err("column index out of range".to_owned());
            }
            statement.raw_bind_parameter(index, sql_param(value)?).map_err(sql_error)?;
            index += 1;
        }
        let columns: Vec<String> = statement.column_names().map(str::to_owned).collect();
        let mut rows = statement.raw_query();
        let mut found = Vec::new();
        // `run` steps the statement to its end, as Node does; `get` stops at the first row.
        while let Some(row) = rows.next().map_err(sql_error)? {
            if mode == "run" {
                continue;
            }
            let values = (0..columns.len()).map(|index| row.get_ref(index).map_err(sql_error).and_then(js_value));
            found.push(Value::Array(values.collect::<Result<_, _>>()?));
            if mode == "get" {
                break;
            }
        }
        drop(rows);
        Ok(match mode {
            "run" => json!({ "changes": db.changes(), "lastInsertRowid": db.last_insert_rowid() }),
            _ => json!({ "columns": columns, "rows": found }),
        }
        .to_string())
    }

    fn serialize(&self, db: u32) -> Result<Vec<u8>, String> {
        let mut databases = self.databases.borrow_mut();
        let db = databases.get_mut(&db).ok_or("database is not open")?;
        Ok(db.serialize(rusqlite::MAIN_DB).map_err(sql_error)?.to_vec())
    }

    fn deserialize(&self, db: u32, data: &[u8]) -> Result<(), String> {
        let mut databases = self.databases.borrow_mut();
        let db = databases.get_mut(&db).ok_or("database is not open")?;
        db.flush_prepared_statement_cache();
        db.deserialize_read_exact(rusqlite::MAIN_DB, data, data.len(), false).map_err(sql_error)
    }

    fn close(&self, db: u32) {
        self.databases.borrow_mut().remove(&db);
    }
}

/// Starts an isolate for the app in `dir` with `vars` as its `env`, and its actors when it has a `state` file.
async fn load(
    dir: &Path,
    vars: &str,
    state: Option<&Path>,
    limits: Limits,
    isolates: crate::Isolates,
    identity: Identity,
    telemetry: Option<extensions::Telemetry>,
) -> Result<(JsRuntime, Guard), Box<dyn Error>> {
    let dir = std::fs::canonicalize(dir)?;
    let mut runtime = JsRuntime::try_new(RuntimeOptions {
        extensions: extensions::extensions(),
        startup_snapshot: Some(SNAPSHOT),
        module_loader: Some(Rc::new(Loader)),
        create_params: limits.create_params(),
        ..Default::default()
    })?;
    let guard = Guard::new(&mut runtime, limits);
    match evaluate(&mut runtime, &guard, &dir, vars, state, limits, isolates, identity, telemetry).await {
        Ok(()) => Ok((runtime, guard)),
        Err(error) => Err(guard.exceeded().map_or(error, |reason| format!("The app stopped: {reason}").into())),
    }
}

/// Boots the app isolate and evaluates the app's modules.
async fn evaluate(
    runtime: &mut JsRuntime,
    guard: &Guard,
    dir: &Path,
    vars: &str,
    state: Option<&Path>,
    limits: Limits,
    isolates: crate::Isolates,
    identity: Identity,
    telemetry: Option<extensions::Telemetry>,
) -> Result<(), Box<dyn Error>> {
    let boot = crate::Boot { vars: vars.to_owned(), assets: Some(dir.join("assets")), identity, telemetry };
    let boot_script = boot.script(state.map(|_| &isolates));
    runtime.op_state().borrow_mut().put(fetcher(boot.identity.clone())?);
    if let Some(telemetry) = &boot.telemetry {
        runtime.op_state().borrow_mut().put(telemetry.clone());
    }
    // The heap limit does not count SQLite's memory, so an isolate held to a heap limit gets no databases to escape it with.
    if limits.heap_mb.is_none() {
        let databases: extensions::SharedMemorySqlite = Rc::new(MemoryDatabases::default());
        runtime.op_state().borrow_mut().put(databases);
    }
    if let Some(state) = state {
        let bundle = dir.join("actors.js");
        if !bundle.is_file() {
            return Err(format!("{} is missing: a deploy with a state file runs the actors it defines", bundle.display()).into());
        }
        let actors: extensions::SharedActorHost = Rc::new(AppActors {
            bundle,
            limits,
            isolates,
            boot: boot.clone(),
            state: state.to_owned(),
            file: RefCell::default(),
            actors: RefCell::default(),
            lines: Rc::default(),
        });
        runtime.op_state().borrow_mut().put(actors);
    }

    guard.run(|| runtime.execute_script("<days:app-boot>", boot_script))?;

    let main = ModuleSpecifier::from_file_path(dir.join("index.js")).map_err(|()| "the app directory is not absolute")?;
    let id = guard.timed(runtime.load_main_es_module(&main)).await?;
    let evaluated = guard.run(|| runtime.mod_evaluate(id));
    guard.timed(runtime.run_event_loop(PollEventLoopOptions::default())).await?;
    guard.timed(evaluated).await?;
    let namespace = runtime.get_module_namespace(id)?;
    {
        deno_core::scope!(scope, runtime);
        let namespace = v8::Local::new(scope, namespace);
        let global = scope.get_current_context().global(scope);
        let key = v8::String::new(scope, "__daysAppMain").ok_or("v8 string")?;
        global.set(scope, key.into(), namespace.into());
    }
    Ok(())
}

/// An incoming request body, as JS reads it.
struct IncomingBody(Incoming);

impl extensions::BodySource for IncomingBody {
    fn next(&mut self) -> Pin<Box<dyn Future<Output = Result<Option<Vec<u8>>, String>> + '_>> {
        Box::pin(async move {
            while let Some(frame) = self.0.frame().await {
                if let Ok(data) = frame.map_err(|error| error.to_string())?.into_data() {
                    return Ok(Some(data.to_vec()));
                }
            }
            Ok(None)
        })
    }
}

/// A request for an app version's thread. `gone` resolves once the client no longer waits for the answer.
struct Job {
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    body: Option<Incoming>,
    reply: oneshot::Sender<Reply>,
    chunks: mpsc::Sender<extensions::Chunk>,
    gone: oneshot::Receiver<()>,
}

/// Hands `job` to the app's fetch handler as request `id`.
fn start(runtime: &mut JsRuntime, id: u32, job: Job, aborts: &mpsc::UnboundedSender<u32>) {
    let Job { method, url, headers, body, reply, chunks, gone } = job;
    let aborts = aborts.clone();
    tokio::spawn(async move {
        let _ = gone.await;
        let _ = aborts.send(id);
    });
    let rid = {
        let state = runtime.op_state();
        let mut state = state.borrow_mut();
        state.borrow_mut::<extensions::Exchanges>().0.insert(id, extensions::Exchange { reply: Some(reply), body: chunks });
        body.map(|body| extensions::add_body(&mut state, Box::new(IncomingBody(body))))
    };
    let call = format!(
        "globalThis.__daysApp.serve(globalThis.__daysAppMain, {id}, {}, {}, {}, {})",
        json!(method),
        json!(url),
        json!(headers),
        json!(rid)
    );
    if let Err(error) = runtime.execute_script("<days:app-request>", call) {
        let exchange = runtime.op_state().borrow_mut().borrow_mut::<extensions::Exchanges>().0.remove(&id);
        if let Some(reply) = exchange.and_then(|exchange| exchange.reply) {
            let _ = reply.send(Reply::Error(error.to_string()));
        }
    }
}

/// Aborts request `id` if the app is still answering it.
fn abort(runtime: &mut JsRuntime, id: u32) {
    if let Err(error) = runtime.execute_script("<days:app-abort>", format!("globalThis.__daysApp.abort({id})")) {
        eprintln!("days: could not abort request {id}: {error}");
    }
}

/// Runs a script of the app isolate whose result nothing waits for.
fn script(runtime: &mut JsRuntime, guard: &Guard, name: &'static str, code: &'static str) {
    if let Err(error) = guard.run(|| runtime.execute_script(name, code)) {
        eprintln!("days: {name} failed: {error}");
    }
}

/// Fails the requests the app isolate was answering when it went over its limits: before their head with an error
/// status, after it by cutting the body short.
fn cut_off(runtime: &mut JsRuntime, reason: &str) {
    let exchanges = std::mem::take(&mut runtime.op_state().borrow_mut().borrow_mut::<extensions::Exchanges>().0);
    let mut bodies = Vec::new();
    for (_, exchange) in exchanges {
        match exchange.reply {
            Some(reply) => {
                let _ = reply.send(Reply::Error(format!("The app stopped: {reason}")));
            }
            None => bodies.push(exchange.body),
        }
    }
    if bodies.is_empty() {
        return;
    }
    // A body gets the error once its client took the chunk before it; this thread does not wait for that.
    let reason = reason.to_owned();
    std::thread::spawn(move || {
        for body in bodies {
            let _ = body.blocking_send(Err(format!("The app stopped: {reason}")));
        }
    });
}

/// Runs one app version on the current thread: loads it, reports the load on `loaded`, then serves jobs until
/// `jobs` closes, and finishes the requests in flight, and its actors' running actions, before it returns.
/// Answers why the version went over its limits, if it did, with the requests it had not started; it stops taking
/// requests at once then.
async fn serve(
    dir: PathBuf,
    vars: String,
    state: Option<PathBuf>,
    limits: Limits,
    isolates: crate::Isolates,
    identity: Identity,
    telemetry: Option<extensions::Telemetry>,
    loaded: oneshot::Sender<Result<(), String>>,
    mut jobs: mpsc::UnboundedReceiver<Job>,
) -> Option<(String, Vec<Job>)> {
    let (mut runtime, guard) = match load(&dir, &vars, state.as_deref(), limits, isolates, identity, telemetry).await {
        Ok(loaded_version) => {
            let _ = loaded.send(Ok(()));
            loaded_version
        }
        Err(error) => {
            let error = error.to_string();
            let _ = loaded.send(Err(error.clone()));
            // Requests sent while it loaded still get an answer.
            while let Some(job) = jobs.recv().await {
                let _ = job.reply.send(Reply::Error(format!("The app did not load: {error}")));
            }
            return None;
        }
    };
    // Delivers what the app's actors left queued, without waiting for a request. It waits for the state file
    // while the version this one replaces still holds it.
    if state.is_some() {
        script(
            &mut runtime,
            &guard,
            "<days:actors-start>",
            "globalThis.__daysActors?.start().catch((error) => console.error(\"days: the app's actors did not start:\", error))",
        );
    }
    let (aborts_in, mut aborts) = mpsc::unbounded_channel();
    let mut next = 0u32;
    let mut open = true;
    // The event loop has nothing left to do until JS runs again.
    let mut idle = false;
    loop {
        tokio::select! {
            biased;
            job = jobs.recv(), if open => {
                idle = false;
                match job {
                    Some(job) => {
                        next = next.wrapping_add(1);
                        guard.run(|| start(&mut runtime, next, job, &aborts_in));
                    }
                    None => {
                        open = false;
                        if state.is_some() {
                            script(
                                &mut runtime,
                                &guard,
                                "<days:actors-close>",
                                "globalThis.__daysApp.drain().catch((error) => console.error(\"days: the app's actors did not close:\", error))",
                            );
                        }
                    }
                }
            }
            Some(id) = aborts.recv() => {
                idle = false;
                guard.run(|| abort(&mut runtime, id));
            }
            result = guard.timed(runtime.run_event_loop(PollEventLoopOptions::default())), if !idle => {
                // A version that went over its limits stops below; its terminated event loop is not a failure.
                if let Err(error) = result
                    && guard.exceeded().is_none()
                {
                    eprintln!("days: app event loop failed: {error}");
                }
                if !open {
                    break;
                }
                idle = true;
            }
        }
        if let Some(reason) = guard.exceeded() {
            jobs.close();
            let mut unstarted = Vec::new();
            while let Ok(job) = jobs.try_recv() {
                unstarted.push(job);
            }
            cut_off(&mut runtime, &reason);
            return Some((reason, unstarted));
        }
    }
    None
}

/// Starts an app version on its own thread.
/// Starts a version of `app` from `spec` on its own thread. `exceeded` runs once the version went over its limits
/// and stopped, with the requests it had not started.
fn spawn(
    app: &str,
    spec: &Spec,
    identity: Identity,
    telemetry: Option<extensions::Telemetry>,
    loaded: oneshot::Sender<Result<(), String>>,
    alive: mpsc::Sender<()>,
    exceeded: impl FnOnce(Vec<Job>) + Send + 'static,
) -> std::io::Result<mpsc::UnboundedSender<Job>> {
    let (jobs, receiver) = mpsc::unbounded_channel();
    let (dir, vars, state, limits, isolates) =
        (spec.dir.clone(), Value::Object(spec.env.clone()).to_string(), spec.state.clone(), spec.limits, spec.actors.clone());
    let name = app.to_owned();
    std::thread::Builder::new().name(format!("days-app-{app}")).spawn(move || {
        // Held until the thread ends, so a drain can wait for every app thread.
        let _alive = alive;
        match tokio::runtime::Builder::new_current_thread().enable_all().build() {
            Ok(runtime) => {
                if let Some((reason, unstarted)) = runtime.block_on(serve(dir, vars, state, limits, isolates, identity, telemetry, loaded, receiver)) {
                    eprintln!("days: app {name:?} was stopped: {reason}");
                    exceeded(unstarted);
                }
            }
            Err(error) => {
                let _ = loaded.send(Err(format!("could not start the app thread: {error}")));
            }
        }
    })?;
    Ok(jobs)
}

struct Version {
    generation: u64,
    jobs: mpsc::UnboundedSender<Job>,
    identity: Identity,
}

/// What a deploy asks for, as the admin socket takes it and the deployments file keeps it.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct Spec {
    dir: PathBuf,
    #[serde(default)]
    env: serde_json::Map<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    state: Option<PathBuf>,
    #[serde(default)]
    limits: Limits,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    outbound: Vec<Outbound>,
    #[serde(default)]
    actors: crate::Isolates,
}

/// Versions serving requests, versions still loading to replace them, and the deploys to restore after a restart.
#[derive(Default)]
struct Apps {
    live: HashMap<String, Version>,
    loading: HashMap<String, Version>,
    generation: u64,
    specs: std::collections::BTreeMap<String, Spec>,
    /// The deployments file, if days keeps one.
    record: Option<PathBuf>,
    /// Every app thread holds a clone. `None` once days drains: it starts no more versions.
    alive: Option<mpsc::Sender<()>>,
    /// Takes the app and generation of a version that went over its limits and stopped, and the requests it had not
    /// started.
    stopped: Option<mpsc::UnboundedSender<(String, u64, Vec<Job>)>>,
    /// The recent stops of each app, for the delay before its next version starts.
    stops: HashMap<String, Stops>,
    /// Where the isolates' spans and logs go, and this node's name, with `telemetry`.
    telemetry: Option<(mpsc::Sender<String>, String)>,
}

/// An app's versions that went over their limits in a row, each within `STOPS_FORGOTTEN` of the one before.
struct Stops {
    count: u32,
    last: std::time::Instant,
    /// When the next version starts.
    until: std::time::Instant,
}

/// A stop this long after the one before starts a new row.
const STOPS_FORGOTTEN: Duration = Duration::from_secs(60);
/// The delay after the second stop in a row; it doubles with each further one, up to `RESTART_DELAY_MAX`.
const RESTART_DELAY: Duration = Duration::from_secs(1);
const RESTART_DELAY_MAX: Duration = Duration::from_secs(60);

impl Stops {
    /// Counts a stop now, and answers how long to wait before starting the next version: no time after the first
    /// stop in a row.
    fn count(&mut self, now: std::time::Instant) -> Duration {
        if now.duration_since(self.last) > STOPS_FORGOTTEN {
            self.count = 0;
        }
        self.count += 1;
        self.last = now;
        let delay = match self.count {
            1 => Duration::ZERO,
            n => RESTART_DELAY.saturating_mul(1 << (n - 2).min(16)).min(RESTART_DELAY_MAX),
        };
        self.until = now + delay;
        delay
    }
}

impl Apps {
    /// Rewrites the deployments file whole, so a crash leaves the old list or the new one.
    fn save(&self) {
        let Some(path) = &self.record else { return };
        let write = || -> std::io::Result<()> {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            let partial = PathBuf::from(format!("{}.{}", path.display(), std::process::id()));
            let mut file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&partial)?;
            file.write_all(json!({ "apps": self.specs }).to_string().as_bytes())?;
            file.sync_all()?;
            std::fs::rename(&partial, path)
        };
        if let Err(error) = write() {
            eprintln!("days: could not write the deployments file {}: {error}", path.display());
        }
    }
}

type Shared = Arc<Mutex<Apps>>;

/// A response body: whole, or streamed from the app's thread. Dropping a streamed one tells the app the client
/// is gone.
enum AppBody {
    Full(Option<Bytes>),
    Stream { chunks: mpsc::Receiver<extensions::Chunk>, _gone: oneshot::Sender<()> },
}

impl Body for AppBody {
    type Data = Bytes;
    type Error = Box<dyn Error + Send + Sync>;

    fn poll_frame(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        match self.get_mut() {
            AppBody::Full(bytes) => Poll::Ready(bytes.take().map(|bytes| Ok(Frame::data(bytes)))),
            AppBody::Stream { chunks, .. } => chunks
                .poll_recv(cx)
                .map(|chunk| chunk.map(|chunk| chunk.map(|bytes| Frame::data(Bytes::from(bytes))).map_err(Into::into))),
        }
    }
}

fn text(status: StatusCode, body: impl Into<String>) -> Response<AppBody> {
    let mut response = Response::new(AppBody::Full(Some(Bytes::from(body.into()))));
    *response.status_mut() = status;
    response
}

fn json_response(status: StatusCode, value: Value) -> Response<AppBody> {
    let mut response = text(status, value.to_string());
    response.headers_mut().insert(hyper::header::CONTENT_TYPE, hyper::header::HeaderValue::from_static("application/json"));
    response
}

/// Where requests for `app` go now, or the answer to them when they cannot go anywhere.
fn route(apps: &Shared, app: &str) -> Result<mpsc::UnboundedSender<Job>, Response<AppBody>> {
    let apps = apps.lock().expect("apps");
    if apps.alive.is_none() {
        return Err(text(StatusCode::SERVICE_UNAVAILABLE, "days is shutting down\n"));
    }
    apps.live.get(app).map(|version| version.jobs.clone()).ok_or_else(|| text(StatusCode::NOT_FOUND, format!("No app {app:?} is deployed\n")))
}

/// How long a request waits for the version that replaces one that went over its limits.
const REPLACEMENT_WAIT: Duration = Duration::from_secs(10);

/// The app port: runs `/apps/<name>/...` through app `<name>`.
async fn handle(apps: Shared, request: Request<Incoming>) -> Result<Response<AppBody>, Infallible> {
    let app = request.uri().path().strip_prefix("/apps/").and_then(|rest| rest.split('/').next()).unwrap_or("").to_owned();
    if let Err(answer) = route(&apps, &app) {
        return Ok(answer);
    }
    let (parts, body) = request.into_parts();
    let host = parts
        .headers
        .get(hyper::header::HOST)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
        .or_else(|| parts.uri.authority().map(ToString::to_string))
        .unwrap_or_else(|| "localhost".to_owned());
    let url = format!("http://{host}{}", parts.uri.path_and_query().map_or("/", |path| path.as_str()));
    let headers = parts
        .headers
        .iter()
        .map(|(name, value)| (name.to_string(), String::from_utf8_lossy(value.as_bytes()).into_owned()))
        .collect();
    let body = (parts.method != Method::GET && parts.method != Method::HEAD && !body.is_end_stream()).then_some(body);
    let (reply, replied) = oneshot::channel();
    // Room for one chunk, so the app waits while the client is behind.
    let (chunks, chunks_out) = mpsc::channel(1);
    let (gone, gone_in) = oneshot::channel();
    let job = Job { method: parts.method.to_string(), url, headers, body, reply, chunks, gone: gone_in };
    let mut job = job;
    let waiting = std::time::Instant::now();
    loop {
        let jobs = match route(&apps, &app) {
            Ok(jobs) => jobs,
            Err(answer) => return Ok(answer),
        };
        match jobs.send(job) {
            Ok(()) => break,
            // The version went over its limits and stopped taking requests; its replacement registers shortly.
            Err(mpsc::error::SendError(unsent)) => {
                let restarting = apps.lock().expect("apps").stops.get(&app).map(|stops| stops.until);
                if let Some(until) = restarting.filter(|until| *until > std::time::Instant::now()) {
                    let mut answer = text(StatusCode::SERVICE_UNAVAILABLE, format!("App {app:?} is restarting\n"));
                    let seconds = until.saturating_duration_since(std::time::Instant::now()).as_secs_f64().ceil() as u64;
                    answer.headers_mut().insert(hyper::header::RETRY_AFTER, hyper::header::HeaderValue::from(seconds.max(1)));
                    return Ok(answer);
                }
                if waiting.elapsed() > REPLACEMENT_WAIT {
                    return Ok(text(StatusCode::SERVICE_UNAVAILABLE, format!("App {app:?} is restarting\n")));
                }
                job = unsent;
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
    }
    Ok(match replied.await {
        Ok(Reply::Head { status, headers }) => {
            let mut builder = Response::builder().status(status);
            for (name, value) in headers {
                builder = builder.header(name, value);
            }
            builder
                .body(AppBody::Stream { chunks: chunks_out, _gone: gone })
                .unwrap_or_else(|error| text(StatusCode::INTERNAL_SERVER_ERROR, format!("The app answered an invalid response: {error}\n")))
        }
        Ok(Reply::Error(message)) => {
            eprintln!("days: app {app:?} failed to answer: {message}");
            text(StatusCode::INTERNAL_SERVER_ERROR, "The app failed to answer\n")
        }
        Err(_) => text(StatusCode::INTERNAL_SERVER_ERROR, "The app stopped before it answered\n"),
    })
}

/// Loads a version of `app` and makes it live once it loaded, then keeps its spec in the deployments file. The
/// version is registered before this returns, so requests sent after it wait for the version to load.
fn deploy(apps: &Shared, app: String, spec: Spec) -> impl Future<Output = Result<(), (StatusCode, String)>> + use<> {
    let (loaded, load) = oneshot::channel();
    let registered = (|| {
        let mut apps = apps.lock().expect("apps");
        let alive = apps.alive.clone().ok_or((StatusCode::SERVICE_UNAVAILABLE, "days is shutting down".to_owned()))?;
        apps.generation += 1;
        let generation = apps.generation;
        let stopped = apps.stopped.clone();
        let name = app.clone();
        let exceeded = move |unstarted| {
            if let Some(stopped) = stopped {
                let _ = stopped.send((name, generation, unstarted));
            }
        };
        let identity = Identity::new(&spec.outbound).map_err(|error| (StatusCode::BAD_REQUEST, format!("A deploy's outbound is invalid: {error}")))?;
        let telemetry = apps.telemetry.as_ref().map(|(records, node)| extensions::Telemetry {
            tags: Arc::from(format!("\"app\":{},\"node\":{}", json!(app), json!(node))),
            records: records.clone(),
        });
        let jobs = spawn(&app, &spec, identity.clone(), telemetry, loaded, alive, exceeded)
            .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
        let version = Version { generation, jobs, identity: identity.clone() };
        // The live version keeps serving until this one loads. A first version, or one replacing a version that
        // stopped, queues requests.
        if apps.live.get(&app).is_some_and(|live| !live.jobs.is_closed()) {
            apps.loading.insert(app.clone(), version);
        } else {
            apps.live.insert(app.clone(), version);
        }
        Ok((generation, identity))
    })();
    let apps = apps.clone();
    async move {
        let (generation, identity) = registered?;
        let result = load.await.unwrap_or_else(|_| Err("the app thread stopped".to_owned()));
        let mut apps = apps.lock().expect("apps");
        let is = |versions: &HashMap<String, Version>| versions.get(&app).is_some_and(|version| version.generation == generation);
        let (is_loading, is_live) = (is(&apps.loading), is(&apps.live));
        let keep = |apps: &mut Apps, app: String| {
            // `PUT /apps/<name>/outbound` may have changed the identity while the version loaded.
            apps.specs.insert(app, Spec { outbound: identity.outbound(), ..spec });
            apps.save();
        };
        match result {
            Ok(()) if is_loading => {
                let version = apps.loading.remove(&app).expect("loading version");
                apps.live.insert(app.clone(), version);
                keep(&mut apps, app);
                Ok(())
            }
            Ok(()) if is_live => {
                keep(&mut apps, app);
                Ok(())
            }
            Ok(()) => Err((StatusCode::CONFLICT, "A later deploy or remove replaced this one".to_owned())),
            Err(message) => {
                if is_loading {
                    apps.loading.remove(&app);
                }
                if is_live {
                    apps.live.remove(&app);
                }
                Err((StatusCode::UNPROCESSABLE_ENTITY, message))
            }
        }
    }
}

async fn deploy_request(apps: &Shared, app: String, body: Incoming) -> Response<AppBody> {
    let body = match body.collect().await {
        Ok(body) => body.to_bytes(),
        Err(error) => return json_response(StatusCode::BAD_REQUEST, json!({ "error": error.to_string() })),
    };
    let spec: Value = match serde_json::from_slice(&body) {
        Ok(spec) => spec,
        Err(error) => return json_response(StatusCode::BAD_REQUEST, json!({ "error": format!("Not JSON: {error}") })),
    };
    let Some(dir) = spec.get("dir").and_then(Value::as_str) else {
        return json_response(StatusCode::BAD_REQUEST, json!({ "error": "A deploy needs a dir" }));
    };
    let env = match spec.get("env") {
        None => serde_json::Map::new(),
        Some(Value::Object(vars)) => vars.clone(),
        Some(_) => return json_response(StatusCode::BAD_REQUEST, json!({ "error": "A deploy's env must be an object" })),
    };
    let state = match spec.get("state") {
        None | Some(Value::Null) => None,
        Some(Value::String(path)) => Some(PathBuf::from(path)),
        Some(_) => return json_response(StatusCode::BAD_REQUEST, json!({ "error": "A deploy's state must be a file path" })),
    };
    let limits = match spec.get("limits") {
        None | Some(Value::Null) => Limits::default(),
        Some(limits) => match serde_json::from_value::<Limits>(limits.clone()).map_err(|error| error.to_string()).and_then(|limits| limits.check().map(|()| limits)) {
            Ok(limits) => limits,
            Err(error) => return json_response(StatusCode::BAD_REQUEST, json!({ "error": format!("A deploy's limits are invalid: {error}") })),
        },
    };
    let actors = match spec.get("actors") {
        None | Some(Value::Null) => crate::Isolates::default(),
        Some(actors) => match serde_json::from_value::<crate::Isolates>(actors.clone()).map_err(|error| error.to_string()).and_then(|actors| actors.check().map(|()| actors)) {
            Ok(actors) => actors,
            Err(error) => return json_response(StatusCode::BAD_REQUEST, json!({ "error": format!("A deploy's actors are invalid: {error}") })),
        },
    };
    let outbound = match parse_outbound(spec.get("outbound").cloned().unwrap_or(Value::Null)) {
        Ok(outbound) => outbound,
        Err(error) => return json_response(StatusCode::BAD_REQUEST, json!({ "error": error })),
    };
    match deploy(apps, app, Spec { dir: PathBuf::from(dir), env, state, limits, outbound, actors }).await {
        Ok(()) => json_response(StatusCode::OK, json!({ "deployed": true })),
        Err((status, message)) => json_response(status, json!({ "error": message })),
    }
}

/// A deploy's `outbound`, checked as the identity it makes.
fn parse_outbound(value: Value) -> Result<Vec<Outbound>, String> {
    if value.is_null() {
        return Ok(Vec::new());
    }
    let outbound = serde_json::from_value::<Vec<Outbound>>(value).map_err(|error| format!("A deploy's outbound is invalid: {error}"))?;
    Identity::new(&outbound).map_err(|error| format!("A deploy's outbound is invalid: {error}"))?;
    Ok(outbound)
}

/// `PUT /apps/<name>/outbound`: replaces the app's identity in the versions running or loading, without reloading
/// them, and in the deployments file.
async fn outbound_request(apps: &Shared, app: &str, body: Incoming) -> Response<AppBody> {
    let body = match body.collect().await {
        Ok(body) => body.to_bytes(),
        Err(error) => return json_response(StatusCode::BAD_REQUEST, json!({ "error": error.to_string() })),
    };
    let outbound = match serde_json::from_slice::<Value>(&body).map_err(|error| format!("Not JSON: {error}")).and_then(parse_outbound) {
        Ok(outbound) => outbound,
        Err(error) => return json_response(StatusCode::BAD_REQUEST, json!({ "error": error })),
    };
    let mut guard = apps.lock().expect("apps");
    let apps = &mut *guard;
    let versions: Vec<&Version> = apps.live.get(app).into_iter().chain(apps.loading.get(app)).collect();
    if versions.is_empty() {
        return json_response(StatusCode::NOT_FOUND, json!({ "error": format!("No app {app:?} is deployed") }));
    }
    for version in versions {
        // Checked above, so it cannot fail.
        let _ = version.identity.set(&outbound);
    }
    if let Some(spec) = apps.specs.get_mut(app) {
        spec.outbound = outbound;
        apps.save();
    }
    json_response(StatusCode::OK, json!({ "updated": true }))
}

/// The admin socket.
async fn admin(apps: Shared, request: Request<Incoming>) -> Result<Response<AppBody>, Infallible> {
    let path = request.uri().path().to_owned();
    let segments: Vec<&str> = path.trim_matches('/').split('/').collect();
    let method = request.method().clone();
    Ok(match (method, segments.as_slice()) {
        (Method::GET, ["apps"]) => {
            let mut names: Vec<String> = apps.lock().expect("apps").live.keys().cloned().collect();
            names.sort();
            json_response(StatusCode::OK, json!({ "apps": names }))
        }
        (Method::PUT, ["apps", name, "outbound"]) => outbound_request(&apps, name, request.into_body()).await,
        (Method::PUT, ["apps", name]) if !name.is_empty() => deploy_request(&apps, (*name).to_owned(), request.into_body()).await,
        (Method::DELETE, ["apps", name]) => {
            let existed = {
                let mut apps = apps.lock().expect("apps");
                let existed = apps.live.remove(*name).is_some() | apps.loading.remove(*name).is_some();
                apps.stops.remove(*name);
                if apps.specs.remove(*name).is_some() {
                    apps.save();
                }
                existed
            };
            json_response(StatusCode::OK, json!({ "existed": existed }))
        }
        _ => text(StatusCode::NOT_FOUND, "Not found\n"),
    })
}

/// Listens on `path`, replacing a socket file a previous run left behind.
fn bind(path: &str) -> std::io::Result<UnixListener> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    UnixListener::bind(path)
}

/// Serves HTTP/1.1 or h2c on an accepted connection with `handler`, until `connections` shuts it down.
fn accept<S, A, F>(
    accepted: std::io::Result<(S, A)>,
    apps: &Shared,
    connections: &GracefulShutdown,
    handler: fn(Shared, Request<Incoming>) -> F,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    F: Future<Output = Result<Response<AppBody>, Infallible>> + Send + 'static,
{
    let stream = match accepted {
        Ok((stream, _)) => stream,
        Err(error) => {
            eprintln!("days: could not accept a connection: {error}");
            return;
        }
    };
    let apps = apps.clone();
    let watcher = connections.watcher();
    tokio::spawn(async move {
        let service = hyper::service::service_fn(move |request| handler(apps.clone(), request));
        let builder = hyper_util::server::conn::auto::Builder::new(TokioExecutor::new());
        // A client that hangs up mid-request ends its connection with an error; that is not days's.
        let _ = watcher.watch(builder.serve_connection(TokioIo::new(stream), service)).await;
    });
}

/// Starts a fresh version of `app` in place of its version `generation`, which went over its limits and stopped,
/// unless another deploy or a remove replaced that one meanwhile. The requests that version had not started go
/// to whichever version serves the app then.
fn replace_stopped(apps: &Shared, app: String, generation: u64, unstarted: Vec<Job>) {
    // A deploy or a remove may replace the version that stopped.
    fn is_current(apps: &Apps, app: &str, generation: u64) -> bool {
        apps.live.get(app).is_some_and(|live| live.generation == generation) && !apps.loading.contains_key(app)
    }
    let (spec, delay) = {
        let mut guard = apps.lock().expect("apps");
        let apps = &mut *guard;
        let Some(spec) = apps.specs.get(&app).filter(|_| is_current(apps, &app, generation)).cloned() else { return };
        let now = std::time::Instant::now();
        let stops = apps.stops.entry(app.clone()).or_insert(Stops { count: 0, last: now, until: now });
        (spec, stops.count(now))
    };
    if !delay.is_zero() {
        eprintln!("days: app {app:?} stopped again; its next version starts in {} s", delay.as_secs_f64());
        // Dropping the requests it had not started answers them with an error.
        drop(unstarted);
        let apps = apps.clone();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let spec = Some(spec).filter(|_| is_current(&apps.lock().expect("apps"), &app, generation));
            if let Some(spec) = spec
                && let Err((_, message)) = deploy(&apps, app.clone(), spec).await
            {
                eprintln!("days: could not start {app:?} again: {message}");
            }
        });
        return;
    }
    let loading = deploy(apps, app.clone(), spec);
    let name = app.clone();
    tokio::spawn(async move {
        if let Err((_, message)) = loading.await {
            eprintln!("days: could not start {name:?} again: {message}");
        }
    });
    // Dropping a request the app cannot take answers it with an error.
    if let Ok(jobs) = route(apps, &app) {
        for job in unstarted {
            let _ = jobs.send(job);
        }
    }
}

/// The deploys a deployments file keeps; none when it does not exist yet.
fn restore(path: &Path) -> Result<std::collections::BTreeMap<String, Spec>, Box<dyn Error>> {
    #[derive(serde::Deserialize)]
    struct Kept {
        apps: std::collections::BTreeMap<String, Spec>,
    }
    match std::fs::read(path) {
        Ok(bytes) => Ok(serde_json::from_slice::<Kept>(&bytes).map_err(|error| format!("{}: {error}", path.display()))?.apps),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Default::default()),
        Err(error) => Err(format!("{}: {error}", path.display()).into()),
    }
}

/// The config file of `days --apps <config.json>`.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Options {
    /// The TCP address apps are served on, such as `0.0.0.0:8080`.
    listen: String,
    /// The Unix socket apps are managed on.
    admin: String,
    /// The file that keeps the deployed apps across a restart.
    #[serde(default)]
    deployments: Option<String>,
    /// How long a stop waits for requests and actor actions in flight before it cuts them off.
    #[serde(default)]
    drain_timeout_ms: Option<u64>,
    /// Where spans and logs go.
    #[serde(default)]
    telemetry: Option<String>,
}

impl Options {
    pub const USAGE: &str = "<config.json>";

    /// Reads the config file at `path`. An unknown or missing key fails, so a typo does not go unnoticed.
    pub fn load(path: &str) -> Result<Self, Box<dyn Error>> {
        let bytes = std::fs::read(path).map_err(|error| format!("{path}: {error}"))?;
        Ok(serde_json::from_slice(&bytes).map_err(|error| format!("{path}: {error}"))?)
    }
}

pub async fn run(options: Options) -> Result<(), Box<dyn Error>> {
    let Options { listen, admin: admin_path, deployments, drain_timeout_ms, telemetry } = options;
    let drain_timeout = drain_timeout_ms.map(Duration::from_millis);
    let (listen, admin_path, deployments) = (listen.as_str(), admin_path.as_str(), deployments.as_deref());
    let apps: Shared = Arc::default();
    let (alive, mut finished) = mpsc::channel::<()>(1);
    let (stopped, mut stops) = mpsc::unbounded_channel();
    {
        let mut apps = apps.lock().expect("apps");
        apps.alive = Some(alive);
        apps.stopped = Some(stopped);
    }
    let shipping = telemetry.map(|url| {
        let (records, queued) = mpsc::channel(TELEMETRY_QUEUE);
        apps.lock().expect("apps").telemetry = Some((records, node_name()));
        tokio::spawn(ship(url, queued))
    });
    if let Some(path) = deployments {
        let path = PathBuf::from(path);
        let kept = restore(&path)?;
        {
            let mut apps = apps.lock().expect("apps");
            apps.specs = kept.clone();
            apps.record = Some(path);
        }
        for (app, spec) in kept {
            let loading = deploy(&apps, app.clone(), spec);
            tokio::spawn(async move {
                if let Err((_, message)) = loading.await {
                    eprintln!("days: could not deploy {app:?} again: {message}");
                }
            });
        }
    }
    let app_listener = tokio::net::TcpListener::bind(listen).await.map_err(|error| format!("--listen {listen}: {error}"))?;
    let admin_listener = bind(admin_path)?;
    std::fs::set_permissions(admin_path, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let connections = GracefulShutdown::new();
    loop {
        tokio::select! {
            accepted = app_listener.accept() => accept(accepted.inspect(|(stream, _)| { let _ = stream.set_nodelay(true); }), &apps, &connections, handle),
            accepted = admin_listener.accept() => accept(accepted, &apps, &connections, admin),
            Some((app, generation, unstarted)) = stops.recv() => replace_stopped(&apps, app, generation, unstarted),
            _ = terminate.recv() => break,
            _ = tokio::signal::ctrl_c() => break,
        }
    }
    drop((app_listener, admin_listener));
    // Closing every version's jobs makes its thread finish its requests in flight and its actors' running
    // actions, then end. The deployments file keeps the apps for the next start.
    {
        let mut apps = apps.lock().expect("apps");
        apps.alive = None;
        apps.live.clear();
        apps.loading.clear();
    }
    // Connections keep running on this runtime meanwhile, and answer 503 to new requests. Once the apps are done,
    // each connection sends the rest of the responses they gave it, then closes, before days exits.
    let drained = async {
        while finished.recv().await.is_some() {}
        connections.shutdown().await;
    };
    match drain_timeout {
        None => drained.await,
        Some(limit) => {
            if tokio::time::timeout(limit, drained).await.is_err() {
                // Returning ends the process, and with it the app threads still running.
                eprintln!("days: requests or actor actions were still running after the {}s drain timeout", limit.as_secs_f64());
            }
        }
    }
    // The isolates' senders went with their threads; this one is the last. What is queued still goes out.
    apps.lock().expect("apps").telemetry = None;
    if let Some(shipping) = shipping
        && tokio::time::timeout(Duration::from_secs(5), shipping).await.is_err()
    {
        eprintln!("days: telemetry still queued after 5 s was dropped");
    }
    let _ = std::fs::remove_file(admin_path);
    Ok(())
}

/// Spans and logs waiting to be sent. Past this many, new ones are dropped.
const TELEMETRY_QUEUE: usize = 16_384;
/// The most records one batch carries, and the longest a record waits for its batch.
const TELEMETRY_BATCH: usize = 1_000;
const TELEMETRY_FLUSH: Duration = Duration::from_secs(1);

/// This machine's name, which each record carries as its `node`.
fn node_name() -> String {
    std::env::var("HOSTNAME")
        .ok()
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok())
        .map(|name| name.trim().to_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "days".to_owned())
}

/// POSTs the records, one JSON object per line, to `url` in batches, until every sender is gone. A batch that fails
/// is dropped: a collector such as Vector buffers on disk, days does not.
async fn ship(url: String, mut records: mpsc::Receiver<String>) {
    let client = reqwest::Client::new();
    let mut open = true;
    while open {
        let Some(first) = records.recv().await else { break };
        let mut batch = first + "\n";
        let mut count = 1;
        let deadline = tokio::time::Instant::now() + TELEMETRY_FLUSH;
        while count < TELEMETRY_BATCH {
            match tokio::time::timeout_at(deadline, records.recv()).await {
                Ok(Some(record)) => {
                    batch.push_str(&record);
                    batch.push('\n');
                    count += 1;
                }
                Ok(None) => {
                    open = false;
                    break;
                }
                Err(_) => break,
            }
        }
        let sent = client.post(&url).header(hyper::header::CONTENT_TYPE, "application/x-ndjson").body(batch).send().await;
        match sent.map(|response| response.status()) {
            Ok(status) if status.is_success() => {}
            Ok(status) => eprintln!("days: the telemetry collector answered {status}; {count} records were dropped"),
            Err(error) => eprintln!("days: could not send telemetry: {}; {count} records were dropped", describe(error)),
        }
    }
}

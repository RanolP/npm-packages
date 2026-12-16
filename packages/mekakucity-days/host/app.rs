//! `days --apps` serves many Worker-style app bundles from one process. Each deployed app version runs in its
//! own isolate on its own thread. The controller writes one message per line on stdin; days answers one line per
//! message on stdout, in the order they finish, with the message's `id`:
//!
//! - `{"t":"deploy","id":N,"app":NAME,"dir":DIR,"env":{...}}` loads `DIR/index.js` (assets in `DIR/assets`) and
//!   answers `{"id":N,"t":"deployed"}`. A redeploy keeps the running version serving until the new one loads, and
//!   if the new one fails to load, the old one stays.
//! - `{"t":"request","id":N,"app":NAME,"method":"GET","url":...,"headers":[[name,value]],"body":base64|null}`
//!   answers `{"id":N,"t":"response","status":200,"headers":[[name,value]],"body":base64}`. Requests sent before
//!   an app's first version loads wait for it.
//! - `{"t":"remove","id":N,"app":NAME}` answers `{"id":N,"t":"removed","existed":bool}`. Requests in flight finish.
//! - Anything that fails answers `{"id":N,"t":"error","message":...}`.
//!
//! Isolates start from a snapshot of deno's web APIs and the Node and `cloudflare:workers` shims in
//! `host/app/globals.js`, which build.rs makes.

mod extensions;

use deno_core::{
    JsRuntime, ModuleLoadOptions, ModuleLoadReferrer, ModuleLoadResponse, ModuleLoader, ModuleResolveResponse,
    ModuleSource, ModuleSourceCode, ModuleSpecifier, ModuleType, PollEventLoopOptions,
    ResolutionKind, RuntimeOptions, resolve_import, v8,
};
use deno_error::JsErrorBox;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::error::Error;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

static SNAPSHOT: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/app.snapshot"));

/// The built-in modules apps import, by every name they import them under, and the shim each maps to.
const BUILTINS: &[(&str, &str)] = &[
    ("node:async_hooks", "node:async_hooks"),
    ("async_hooks", "node:async_hooks"),
    ("node:buffer", "node:buffer"),
    ("buffer", "node:buffer"),
    ("node:crypto", "node:crypto"),
    ("crypto", "node:crypto"),
    ("node:events", "node:events"),
    ("events", "node:events"),
    ("node:process", "node:process"),
    ("process", "node:process"),
    ("node:util", "node:util"),
    ("util", "node:util"),
    ("cloudflare:workers", "cloudflare:workers"),
];

/// Export names of each shim, beyond `default`.
fn exports_of(builtin: &str) -> &'static [&'static str] {
    match builtin {
        "node:async_hooks" => &["AsyncLocalStorage", "createHook", "executionAsyncId", "triggerAsyncId"],
        "node:buffer" => &["Buffer"],
        "node:crypto" => &["createHash", "randomUUID", "randomBytes", "getRandomValues", "webcrypto", "subtle"],
        "node:events" => &["EventEmitter"],
        "node:process" => &["env", "argv", "nextTick", "cwd", "platform", "versions"],
        "node:util" => &["inspect", "format", "isDeepStrictEqual", "promisify", "types", "TextEncoder", "TextDecoder"],
        "cloudflare:workers" => &["env", "WorkerEntrypoint", "DurableObject", "WorkflowEntrypoint"],
        _ => &[],
    }
}

/// Loads the bundle's files from disk and the built-ins from `__daysApp.modules`.
struct Loader;

impl ModuleLoader for Loader {
    fn resolve(&self, specifier: &str, referrer: &str, _kind: ResolutionKind) -> ModuleResolveResponse {
        if let Some((_, builtin)) = BUILTINS.iter().find(|(name, _)| *name == specifier) {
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

type Output = extensions::Responses;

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

impl extensions::FetchBody for HttpBody {
    fn next(&mut self) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Option<Vec<u8>>, String>> + '_>> {
        Box::pin(async move { Ok(self.0.chunk().await.map_err(describe)?.map(|chunk| chunk.to_vec())) })
    }
}

/// Sends an app's outbound `fetch` calls with reqwest. Each app thread has its own client, because a client's
/// pooled connections belong to the tokio runtime that opened them.
struct Http(reqwest::Client);

impl extensions::Fetcher for Http {
    fn fetch(
        &self,
        request: extensions::FetchRequest,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<extensions::FetchResponse, String>>>> {
        let client = self.0.clone();
        Box::pin(async move {
            let method = reqwest::Method::from_bytes(request.method.as_bytes()).map_err(|error| error.to_string())?;
            let mut builder = client.request(method, &request.url);
            for (name, value) in &request.headers {
                builder = builder.header(name, value);
            }
            if let Some(body) = request.body {
                builder = builder.body(body.to_vec());
            }
            let response = builder.send().await.map_err(describe)?;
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

/// Starts an isolate for the app in `dir` with `vars` as its `env`.
async fn load(dir: &Path, vars: &str, output: Output) -> Result<JsRuntime, Box<dyn Error>> {
    let dir = std::fs::canonicalize(dir)?;
    let mut runtime = JsRuntime::try_new(RuntimeOptions {
        extensions: extensions::extensions(),
        startup_snapshot: Some(SNAPSHOT),
        module_loader: Some(Rc::new(Loader)),
        ..Default::default()
    })?;
    runtime.op_state().borrow_mut().put(output);
    let http: extensions::SharedFetcher = Rc::new(Http(reqwest::Client::builder().build()?));
    runtime.op_state().borrow_mut().put(http);

    let assets = serde_json::to_string(&dir.join("assets").to_string_lossy())?;
    runtime.execute_script("<days:app-boot>", format!("globalThis.__daysApp.boot({vars}, {assets})"))?;

    let main = ModuleSpecifier::from_file_path(dir.join("index.js")).map_err(|()| "the app directory is not absolute")?;
    let id = runtime.load_main_es_module(&main).await?;
    let evaluated = runtime.mod_evaluate(id);
    runtime.run_event_loop(PollEventLoopOptions::default()).await?;
    evaluated.await?;
    let namespace = runtime.get_module_namespace(id)?;
    {
        deno_core::scope!(scope, runtime);
        let namespace = v8::Local::new(scope, namespace);
        let global = scope.get_current_context().global(scope);
        let key = v8::String::new(scope, "__daysAppMain").ok_or("v8 string")?;
        global.set(scope, key.into(), namespace.into());
    }
    Ok(runtime)
}

/// An `error` line answering the message `line`.
fn error_line(line: &str, message: &str) -> String {
    let id = serde_json::from_str::<Value>(line).ok().and_then(|value| value.get("id").cloned()).unwrap_or(Value::Null);
    json!({ "id": id, "t": "error", "message": message }).to_string()
}

enum Event {
    Line(String),
    Loaded { app: String, generation: u64, id: Value, result: Result<(), String> },
}

/// One version of an app: its isolate's thread takes request lines from `requests`, and the ids of requests to
/// abort from `aborts`.
struct Version {
    generation: u64,
    requests: mpsc::UnboundedSender<String>,
    aborts: mpsc::UnboundedSender<String>,
}

/// Aborts the request with the id `id` (JSON) if this isolate is still serving it.
fn abort(runtime: &mut JsRuntime, id: &str) {
    if let Err(error) = runtime.execute_script("<days:app-abort>", format!("globalThis.__daysApp.abort({id})")) {
        eprintln!("days: could not abort request {id}: {error}");
    }
}

/// Runs one app version on the current thread: loads it, reports the load as `Event::Loaded`, then serves
/// request lines until `requests` closes, and finishes the requests in flight before it returns. Aborts reach
/// it until then.
async fn serve(
    dir: PathBuf,
    vars: String,
    output: Output,
    loaded: impl FnOnce(Result<(), String>),
    mut requests: mpsc::UnboundedReceiver<String>,
    mut aborts: mpsc::UnboundedReceiver<String>,
) {
    let mut runtime = match load(&dir, &vars, output.clone()).await {
        Ok(runtime) => {
            loaded(Ok(()));
            runtime
        }
        Err(error) => {
            let error = error.to_string();
            loaded(Err(error.clone()));
            // Requests sent while it loaded still get an answer.
            while let Some(line) = requests.recv().await {
                let _ = output.send(error_line(&line, &format!("The app did not load: {error}")));
            }
            return;
        }
    };
    // The event loop has nothing left to do until JS runs again.
    let mut idle = false;
    loop {
        tokio::select! {
            biased;
            line = requests.recv() => {
                let Some(line) = line else { break };
                idle = false;
                let call = match serde_json::to_string(&line) {
                    Ok(line) => format!("globalThis.__daysApp.serve(globalThis.__daysAppMain, {line})"),
                    Err(error) => {
                        let _ = output.send(error_line(&line, &error.to_string()));
                        continue;
                    }
                };
                if let Err(error) = runtime.execute_script("<days:app-request>", call) {
                    let _ = output.send(error_line(&line, &error.to_string()));
                }
            }
            Some(id) = aborts.recv() => {
                idle = false;
                abort(&mut runtime, &id);
            }
            result = runtime.run_event_loop(PollEventLoopOptions::default()), if !idle => {
                if let Err(error) = result {
                    eprintln!("days: app event loop failed: {error}");
                }
                idle = true;
            }
        }
    }
    loop {
        tokio::select! {
            biased;
            Some(id) = aborts.recv() => abort(&mut runtime, &id),
            result = runtime.run_event_loop(PollEventLoopOptions::default()) => {
                if let Err(error) = result {
                    eprintln!("days: app event loop failed: {error}");
                }
                break;
            }
        }
    }
}

/// Starts an app version on its own thread.
fn spawn(app: String, generation: u64, id: Value, dir: PathBuf, vars: String, output: Output, events: mpsc::UnboundedSender<Event>) -> Result<Version, Box<dyn Error>> {
    let (requests, request_receiver) = mpsc::unbounded_channel();
    let (aborts, abort_receiver) = mpsc::unbounded_channel();
    std::thread::Builder::new().name(format!("days-app-{app}")).spawn(move || {
        let loaded = move |result| {
            let _ = events.send(Event::Loaded { app, generation, id, result });
        };
        match tokio::runtime::Builder::new_current_thread().enable_all().build() {
            Ok(runtime) => runtime.block_on(serve(dir, vars, output, loaded, request_receiver, abort_receiver)),
            Err(error) => loaded(Err(format!("could not start the app thread: {error}"))),
        }
    })?;
    Ok(Version { generation, requests, aborts })
}

pub async fn run() -> Result<(), Box<dyn Error>> {
    let (lines, mut lines_out) = mpsc::unbounded_channel::<extensions::Line>();
    let output = extensions::Responses { lines, budget: std::sync::Arc::new(tokio::sync::Semaphore::new(extensions::CHUNK_BUDGET)) };
    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        // A chunk's share of the budget returns once its line is written, when `_share` drops.
        while let Some((line, _share)) = lines_out.recv().await {
            let written = async {
                stdout.write_all(line.as_bytes()).await?;
                stdout.write_all(b"\n").await?;
                stdout.flush().await
            };
            if written.await.is_err() {
                break;
            }
        }
    });

    let (events_in, mut events) = mpsc::unbounded_channel::<Event>();
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    // Versions serving requests, and versions still loading to replace them.
    let mut live: HashMap<String, Version> = HashMap::new();
    let mut loading: HashMap<String, Version> = HashMap::new();
    // Every version of each app whose thread still runs, replaced or removed ones too, since their requests in
    // flight can still be aborted.
    let mut abortable: HashMap<String, Vec<mpsc::UnboundedSender<String>>> = HashMap::new();
    let mut generation = 0;
    // Deploys not yet answered. Once stdin closes, days still answers them before it exits.
    let mut unanswered = 0;
    let mut reading = true;
    while reading || unanswered > 0 {
        let event = tokio::select! {
            line = lines.next_line(), if reading => match line? {
                Some(line) => Event::Line(line),
                None => {
                    reading = false;
                    continue;
                }
            },
            Some(event) = events.recv() => event,
        };
        match event {
            Event::Line(line) => {
                let message: Value = match serde_json::from_str(&line) {
                    Ok(message) => message,
                    Err(error) => {
                        output.send(error_line(&line, &format!("Not JSON: {error}")))?;
                        continue;
                    }
                };
                let id = message.get("id").cloned().unwrap_or(Value::Null);
                let Some(app) = message.get("app").and_then(Value::as_str).map(str::to_owned) else {
                    output.send(error_line(&line, "The message names no app"))?;
                    continue;
                };
                match message.get("t").and_then(Value::as_str) {
                    Some("deploy") => {
                        let Some(dir) = message.get("dir").and_then(Value::as_str) else {
                            output.send(error_line(&line, "A deploy needs a dir"))?;
                            continue;
                        };
                        let vars = match message.get("env") {
                            None => "{}".to_owned(),
                            Some(Value::Object(vars)) => serde_json::to_string(vars)?,
                            Some(_) => {
                                output.send(error_line(&line, "A deploy's env must be an object"))?;
                                continue;
                            }
                        };
                        generation += 1;
                        unanswered += 1;
                        let version = spawn(app.clone(), generation, id, PathBuf::from(dir), vars, output.clone(), events_in.clone())?;
                        abortable.entry(app.clone()).or_default().push(version.aborts.clone());
                        // The live version keeps serving until this one loads. A first version queues requests.
                        if live.contains_key(&app) {
                            loading.insert(app, version);
                        } else {
                            live.insert(app, version);
                        }
                    }
                    Some("request") => match live.get(&app) {
                        Some(version) if version.requests.send(line.clone()).is_ok() => {}
                        _ => output.send(error_line(&line, &format!("No app {app} is deployed")))?,
                    },
                    // The request's own reply lines answer it, so an abort has no reply of its own.
                    Some("abort") => {
                        if let Some(versions) = abortable.get_mut(&app) {
                            let id = id.to_string();
                            versions.retain(|aborts| aborts.send(id.clone()).is_ok());
                        }
                    }
                    Some("remove") => {
                        let removed = live.remove(&app).is_some() | loading.remove(&app).is_some();
                        output.send(json!({ "id": id, "t": "removed", "existed": removed }).to_string())?;
                    }
                    _ => output.send(error_line(&line, "Unknown message type"))?,
                }
            }
            Event::Loaded { app, generation, id, result } => {
                unanswered -= 1;
                let is = |versions: &HashMap<String, Version>| versions.get(&app).is_some_and(|version| version.generation == generation);
                let (is_loading, is_live) = (is(&loading), is(&live));
                let reply = match result {
                    Ok(()) if is_loading || is_live => {
                        if let Some(version) = loading.remove(&app) {
                            live.insert(app, version);
                        }
                        json!({ "id": id, "t": "deployed" })
                    }
                    Ok(()) => json!({ "id": id, "t": "error", "message": "A later deploy or remove replaced this one" }),
                    Err(message) => {
                        if is_loading {
                            loading.remove(&app);
                        }
                        if is_live {
                            live.remove(&app);
                        }
                        json!({ "id": id, "t": "error", "message": message })
                    }
                };
                output.send(reply.to_string())?;
            }
        }
    }
    // Closing every app's requests lets its thread finish what is in flight; the writer stops once they all
    // dropped their output.
    drop((live, loading, abortable, output));
    writer.await?;
    Ok(())
}

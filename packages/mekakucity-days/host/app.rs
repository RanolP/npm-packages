//! `days --app <dir> [--env <json>]` serves one Worker-style app bundle (`<dir>/index.js`, assets in
//! `<dir>/assets`) from an app isolate. It reads one request per line on stdin and writes one response per line
//! on stdout, in any order:
//!
//! - in: `{"id":N,"method":"GET","url":"http://app/x","headers":[[name,value]],"body":base64|null}`
//! - out: `{"id":N,"t":"response","status":200,"headers":[[name,value]],"body":base64}`, or
//!   `{"id":N,"t":"error","message":"..."}` when the handler throws.
//!
//! The isolate starts from a snapshot of deno's web APIs and the Node and `cloudflare:workers` shims in
//! `host/app/globals.js`, which build.rs makes.

mod extensions;

use deno_core::{
    JsRuntime, ModuleLoadOptions, ModuleLoadReferrer, ModuleLoadResponse, ModuleLoader, ModuleResolveResponse,
    ModuleSource, ModuleSourceCode, ModuleSpecifier, ModuleType, PollEventLoopOptions,
    ResolutionKind, RuntimeOptions, resolve_import, v8,
};
use deno_error::JsErrorBox;
use std::error::Error;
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

pub async fn run(dir: &str, vars: &str) -> Result<(), Box<dyn Error>> {
    let dir = std::fs::canonicalize(dir)?;
    let (responses, mut lines_out) = mpsc::unbounded_channel::<String>();
    let mut runtime = JsRuntime::try_new(RuntimeOptions {
        extensions: extensions::extensions(),
        startup_snapshot: Some(SNAPSHOT),
        module_loader: Some(Rc::new(Loader)),
        ..Default::default()
    })?;
    runtime.op_state().borrow_mut().put::<extensions::Responses>(responses);

    let assets = serde_json::to_string(&dir.join("assets").to_string_lossy())?;
    serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(vars).map_err(|error| format!("--env: {error}"))?;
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

    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(line) = lines_out.recv().await {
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

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    loop {
        let line = tokio::select! {
            biased;
            line = lines.next_line() => line?,
            result = runtime.run_event_loop(PollEventLoopOptions::default()) => {
                result?;
                lines.next_line().await?
            }
        };
        let Some(line) = line else { break };
        let call = format!("globalThis.__daysApp.serve(globalThis.__daysAppMain, {})", serde_json::to_string(&line)?);
        runtime.execute_script("<days:app-request>", call)?;
    }
    // Finish the requests already in flight before stdout closes.
    runtime.run_event_loop(PollEventLoopOptions::default()).await?;
    // The runtime holds the last sender, so dropping it lets the writer drain and stop.
    drop(runtime);
    writer.await?;
    Ok(())
}

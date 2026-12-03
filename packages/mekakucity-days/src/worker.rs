//! Cloudflare Worker host: a fresh isolate per invocation on the app thread, serving the bundle's default.fetch(request, env, ctx).
//! No journal and no actors; env comes from wrangler.jsonc vars, .dev.vars and --var, ASSETS from assets.directory.
use crate::AnyError;
use crate::external::External;
use crate::invocation::Shared;
use crate::modules::{KatsudouLoader, wrapper_specifier};
use crate::node::ported::sys::NodeEnv;
use crate::node::ported::worker::{WorkerConfig, WorkerRequest, WorkerResponse, WorkerState};
use deno_core::{
    JsRuntime, SourceCodeCacheInfo, ModuleLoadOptions, ModuleLoadReferrer, ModuleLoadResponse, ModuleLoader, ModuleSource, ModuleSourceCode,
    ModuleSpecifier, ModuleType, PollEventLoopOptions, ResolutionKind, RuntimeOptions,
};
use deno_error::JsErrorBox;
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::cell::Cell;
use std::sync::{Arc, OnceLock, Weak};
use crate::host::Host;
use tokio::sync::{mpsc, oneshot};

pub(crate) const CLOUDFLARE_WORKERS: &str = "cloudflare-workers";
pub(crate) const CLOUDFLARE_WORKERS_SOURCE: &str = r#"
export const env = new Proxy({}, {
  get: (_, key) => globalThis.__kEnv?.[key],
  has: (_, key) => !!globalThis.__kEnv && key in globalThis.__kEnv,
  ownKeys: () => Reflect.ownKeys(globalThis.__kEnv ?? {}),
  getOwnPropertyDescriptor: (_, key) => {
    const d = Reflect.getOwnPropertyDescriptor(globalThis.__kEnv ?? {}, key);
    return d && { ...d, configurable: true };
  },
});
export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
"#;

struct Job {
    request: WorkerRequest,
    reply: oneshot::Sender<Result<WorkerResponse, String>>,
}

#[derive(Clone)]
pub(crate) struct WorkerApp {
    sender: mpsc::UnboundedSender<Job>,
}

impl WorkerApp {
    pub(crate) fn spawn(app_id: &str, dir: &Path, data_dir: &Path, extra_vars: HashMap<String, String>, host: Arc<OnceLock<Weak<Host>>>) -> Result<Self, AnyError> {
        let dir = dir.canonicalize().map_err(|error| format!("--worker {app_id}: {}: {error}", dir.display()))?;
        let (config, main) = read_config(&dir, extra_vars)?;
        let store = crate::workflow::open(data_dir, app_id, &dir)?;
        let (sender, receiver) = mpsc::unbounded_channel();
        let name = format!("worker-{app_id}");
        let store = SendStore(store);
        std::thread::Builder::new().name(name.clone()).spawn(move || {
            let store = store;
            let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("worker runtime");
            let local = tokio::task::LocalSet::new();
            local.block_on(&runtime, run(name, dir, main, config, store.0, receiver, host));
        })?;
        Ok(Self { sender })
    }

    pub(crate) async fn fetch(&self, request: WorkerRequest) -> Result<WorkerResponse, String> {
        let (reply, answer) = oneshot::channel();
        self.sender.send(Job { request, reply }).map_err(|_| "worker thread has stopped".to_string())?;
        answer.await.map_err(|_| "worker dropped the request".to_string())?
    }
}

/// Removes // and /* */ comments and trailing commas, leaving string contents alone.
pub(crate) fn strip_jsonc(source: &str) -> String {
    let chars: Vec<char> = source.chars().collect();
    let mut out = String::with_capacity(source.len());
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '"' {
            out.push(c);
            i += 1;
            while i < chars.len() {
                out.push(chars[i]);
                if chars[i] == '\\' && i + 1 < chars.len() {
                    out.push(chars[i + 1]);
                    i += 2;
                    continue;
                }
                i += 1;
                if chars[i - 1] == '"' {
                    break;
                }
            }
        } else if c == '/' && chars.get(i + 1) == Some(&'/') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
        } else if c == '/' && chars.get(i + 1) == Some(&'*') {
            i += 2;
            while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i += 2;
        } else {
            out.push(c);
            i += 1;
        }
    }
    // Trailing commas: a comma whose next non-space character closes an object or array.
    let chars: Vec<char> = out.chars().collect();
    let mut result = String::with_capacity(chars.len());
    let mut in_string = false;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if in_string {
            result.push(c);
            if c == '\\' && i + 1 < chars.len() {
                result.push(chars[i + 1]);
                i += 1;
            } else if c == '"' {
                in_string = false;
            }
        } else if c == '"' {
            in_string = true;
            result.push(c);
        } else if c == ',' {
            let next = chars[i + 1..].iter().find(|ch| !ch.is_whitespace());
            if !matches!(next, Some('}') | Some(']')) {
                result.push(c);
            }
        } else {
            result.push(c);
        }
        i += 1;
    }
    result
}

pub(crate) fn read_config(dir: &Path, extra_vars: HashMap<String, String>) -> Result<(WorkerConfig, PathBuf), AnyError> {
    let mut config = WorkerConfig::default();
    let mut main = dir.join("index.js");
    let wrangler = ["wrangler.jsonc", "wrangler.json"].iter().map(|name| dir.join(name)).find(|path| path.is_file());
    if let Some(path) = wrangler {
        let text = std::fs::read_to_string(&path)?;
        let json: serde_json::Value =
            serde_json::from_str(&strip_jsonc(&text)).map_err(|error| format!("{}: {error}", path.display()))?;
        if let Some(vars) = json.get("vars").and_then(|vars| vars.as_object()) {
            for (key, value) in vars {
                let text = match value {
                    serde_json::Value::String(text) => text.clone(),
                    other => other.to_string(),
                };
                config.vars.insert(key.clone(), text);
            }
        }
        if let Some(assets) = json.get("assets").and_then(|assets| assets.get("directory")).and_then(|d| d.as_str()) {
            config.assets_dir = Some(dir.join(assets));
        }
        if let Some(entry) = json.get("main").and_then(|main| main.as_str()) {
            let candidate = dir.join(entry);
            if candidate.is_file() {
                main = candidate;
            }
        }
    }
    if let Ok(text) = std::fs::read_to_string(dir.join(".dev.vars")) {
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if let Some((key, value)) = line.split_once('=') {
                let value = value.trim();
                let value = value
                    .strip_prefix('"').and_then(|v| v.strip_suffix('"'))
                    .or_else(|| value.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')))
                    .unwrap_or(value);
                config.vars.insert(key.trim().to_owned(), value.to_owned());
            }
        }
    }
    config.vars.extend(extra_vars);
    if !main.is_file() {
        return Err(format!("worker entry {} not found", main.display()).into());
    }
    Ok((config, main))
}

/// V8 code caches of user modules, keyed by specifier and a hash of the full source, so an edited file never meets a stale
/// cache. Bounded by an LRU cap: a replaced bundle leaves entries behind that age out as other bundles are used.
const CODE_CACHE_ENTRIES: usize = 64;
static CODE_CACHE: std::sync::Mutex<Vec<(String, u64, Vec<u8>)>> = std::sync::Mutex::new(Vec::new());

fn source_hash(code: &str) -> u64 {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(code.as_bytes());
    u64::from_le_bytes(digest[..8].try_into().expect("sha256 has 32 bytes"))
}

fn cached_code(specifier: &str, hash: u64) -> Option<Vec<u8>> {
    let mut cache = CODE_CACHE.lock().ok()?;
    let at = cache.iter().position(|(s, h, _)| s == specifier && *h == hash)?;
    let entry = cache.remove(at);
    let data = entry.2.clone();
    cache.push(entry);
    Some(data)
}

fn store_code(specifier: &str, hash: u64, data: &[u8]) {
    let Ok(mut cache) = CODE_CACHE.lock() else { return };
    cache.retain(|(s, h, _)| !(s == specifier && *h == hash));
    cache.push((specifier.to_owned(), hash, data.to_vec()));
    while cache.len() > CODE_CACHE_ENTRIES {
        cache.remove(0);
    }
}

/// Resolves cloudflare:workers and bare node builtins; reads file: modules from disk.
pub(crate) struct WorkerLoader {
    pub(crate) inner: KatsudouLoader,
}

impl ModuleLoader for WorkerLoader {
    fn resolve(&self, specifier: &str, referrer: &str, kind: ResolutionKind) -> Result<ModuleSpecifier, JsErrorBox> {
        if specifier == "cloudflare:workers" {
            return ModuleSpecifier::parse(&wrapper_specifier(CLOUDFLARE_WORKERS)).map_err(JsErrorBox::from_err);
        }
        let bare = !specifier.contains(':') && !specifier.starts_with('.') && !specifier.starts_with('/');
        if bare {
            return ModuleSpecifier::parse(&format!("node:{specifier}")).map_err(JsErrorBox::from_err);
        }
        self.inner.resolve(specifier, referrer, kind)
    }

    fn load(&self, specifier: &ModuleSpecifier, referrer: Option<&ModuleLoadReferrer>, options: ModuleLoadOptions) -> ModuleLoadResponse {
        if specifier.scheme() == "file" {
            let loaded = specifier
                .to_file_path()
                .map_err(|_| JsErrorBox::generic(format!("bad file url {specifier}")))
                .and_then(|path| {
                    std::fs::read_to_string(&path).map_err(|error| JsErrorBox::generic(format!("{}: {error}", path.display())))
                })
                .map(|code| {
                    let json = specifier.path().ends_with(".json");
                    let kind = if json { ModuleType::Json } else { ModuleType::JavaScript };
                    let info = (!json).then(|| {
                        let hash = source_hash(&code);
                        SourceCodeCacheInfo { hash, data: cached_code(specifier.as_str(), hash).map(std::borrow::Cow::Owned) }
                    });
                    ModuleSource::new(kind, ModuleSourceCode::String(code.into()), specifier, info)
                });
            return ModuleLoadResponse::Sync(loaded);
        }
        self.inner.load(specifier, referrer, options)
    }

    fn code_cache_ready(&self, specifier: ModuleSpecifier, hash: u64, code_cache: &[u8]) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()>>> {
        store_code(specifier.as_str(), hash, code_cache);
        Box::pin(async {})
    }
}

pub(crate) fn options(snapshot: Option<&'static [u8]>) -> RuntimeOptions {
    let mut extensions = vec![crate::invocation::extension(), crate::process::extension(), crate::modules::extension(), crate::workflow::extension()];
    extensions.extend(crate::node::extensions());
    let wrappers = Rc::new(RefCell::new(HashMap::new()));
    wrappers.borrow_mut().insert(wrapper_specifier(CLOUDFLARE_WORKERS), CLOUDFLARE_WORKERS_SOURCE.to_owned());
    RuntimeOptions {
        extensions,
        module_loader: Some(Rc::new(WorkerLoader { inner: KatsudouLoader { wrappers } })),
        startup_snapshot: snapshot,
        ..Default::default()
    }
}

/// The per-heap op state; a restored snapshot carries none of it, so every heap gets it put again.
pub(crate) fn put_state(state: &mut deno_core::OpState, config: WorkerConfig, store: Option<crate::workflow::WorkflowStore>) {
    let shared: Shared = Rc::new(RefCell::new(None));
    state.put(shared);
    state.put(NodeEnv(config.vars.clone()));
    state.put(External::new(None, &[], None));
    let mut worker = WorkerState::default();
    worker.config = config;
    state.put(worker);
    crate::workflow::install(state, store);
}

pub(crate) fn entry(dir: &Path, main: &Path) -> Result<(ModuleSpecifier, String), AnyError> {
    let entry = ModuleSpecifier::from_file_path(dir.join("__katsudou_entry.js"))
        .map_err(|_| "worker directory is not an absolute path")?;
    let target = ModuleSpecifier::from_file_path(main).map_err(|_| "worker entry is not an absolute path")?;
    let code = format!("import * as ns from {};\nglobalThis.__kNs = ns;\n", serde_json::to_string(target.as_str())?);
    Ok((entry, code))
}

pub(crate) fn start(dir: &Path, main: &Path, config: WorkerConfig, store: Option<crate::workflow::WorkflowStore>) -> Result<(JsRuntime, ModuleSpecifier, String), AnyError> {
    let runtime = JsRuntime::new(options(None));
    put_state(&mut runtime.op_state().borrow_mut(), config, store);
    let (entry, code) = entry(dir, main)?;
    Ok((runtime, entry, code))
}

/// The part of a heap that is the same for every bundle: katsudou's globals on top of the deno_core extensions. It reads
/// no config and runs no user code, so one snapshot of it serves every bundle and every invocation.
pub(crate) fn bootstrap(runtime: &mut JsRuntime) -> Result<(), AnyError> {
    runtime.execute_script("<katsudou_worker_prelude>", include_str!("node/js/worker_prelude.js"))?;
    runtime.execute_script("<katsudou_bootstrap>", include_str!("node/js/bootstrap.js"))?;
    runtime.execute_script("<katsudou_worker_globals>", include_str!("node/js/worker_globals.js"))?;
    runtime.execute_script("<katsudou_worker_workflow>", include_str!("node/js/worker_workflow.js"))?;
    Ok(())
}

pub(crate) async fn load(runtime: &mut JsRuntime, entry: &ModuleSpecifier, code: String) -> Result<(), AnyError> {
    bootstrap(runtime)?;
    load_entry(runtime, entry, code).await
}

/// Evaluates the user module on a bootstrapped heap.
pub(crate) async fn load_entry(runtime: &mut JsRuntime, entry: &ModuleSpecifier, code: String) -> Result<(), AnyError> {
    let module = runtime.load_main_es_module_from_code(entry, code).await?;
    let evaluated = runtime.mod_evaluate(module);
    // Drive the loop only until the module has evaluated; a top-level interval must not hold the cold start.
    runtime.with_event_loop_promise(evaluated, PollEventLoopOptions::default()).await?;
    Ok(())
}

/// Moves the workflow store into the worker thread. The store holds an Rc whose count is 1 here and nothing has cloned
/// it yet, so no other thread can touch it.
struct SendStore(Option<crate::workflow::WorkflowStore>);
unsafe impl Send for SendStore {}

async fn run(name: String, dir: PathBuf, main: PathBuf, config: WorkerConfig, store: Option<crate::workflow::WorkflowStore>, mut receiver: mpsc::UnboundedReceiver<Job>, host: Arc<OnceLock<Weak<Host>>>) {
    // Every invocation is its own heap. Unfinished workflow instances resume in one dedicated heap at app start.
    if store.is_some() {
        tokio::task::spawn_local(serve(name.clone(), dir.clone(), main.clone(), config.clone(), store.clone(), None, host.clone()));
    }
    while let Some(job) = receiver.recv().await {
        tokio::task::spawn_local(serve(name.clone(), dir.clone(), main.clone(), config.clone(), store.clone(), Some(job), host.clone()));
    }
}

/// One invocation: a fresh heap, the handler, then the heap lives until its event loop drains or the cap passes.
async fn serve(name: String, dir: PathBuf, main: PathBuf, config: WorkerConfig, store: Option<crate::workflow::WorkflowStore>, job: Option<Job>, host: Arc<OnceLock<Weak<Host>>>) {
    let heap = crate::heap::fresh(&dir, &main, config, store).await;
    let mut runtime = match heap {
        Ok(runtime) => crate::heap::Owned::new(runtime),
        Err(error) => {
            let message = format!("worker failed to load: {error}");
            eprintln!("{name}: {message}");
            if let Some(job) = job {
                let _ = job.reply.send(Err(message));
            }
            return;
        }
    };
    let (mut reply, mut inner) = match job {
        Some(job) => {
            let (tx, rx) = oneshot::channel();
            {
                let state = runtime.op_state();
                let mut state = state.borrow_mut();
                let worker = state.borrow_mut::<WorkerState>();
                worker.pending.insert(1, job.request);
                worker.replies.insert(1, tx);
            }
            (Some(job.reply), Some(rx))
        }
        None => (None, None),
    };
    // A request is a days root transaction: actor ops from this handler run as the root, outside any actor.
    let mut root: Option<(Arc<Host>, String, Rc<Cell<bool>>)> = None;
    if reply.is_some() {
        if let Some(host) = host.get().and_then(|weak| weak.upgrade()) {
            let mut id = [0u8; 16];
            let mut seed = [0u8; 32];
            crate::invocation::os_random(&mut id);
            crate::invocation::os_random(&mut seed);
            let root_id: String = id.iter().map(|byte| format!("{byte:02x}")).collect();
            let worker_id = name.strip_prefix("worker-").unwrap_or(&name).to_owned();
            // The worker's own id names its actor app; an op fails when no such app exists.
            let app_id = worker_id;
            let finished = Rc::new(Cell::new(false));
            runtime.op_state().borrow_mut().put(crate::invocation::RootBinding {
                host: host.clone(),
                app_id,
                root_id: root_id.clone(),
                seed,
                seq: Rc::new(Cell::new(0)),
                finished: finished.clone(),
                staged: Rc::new(Cell::new(false)),
            });
            root = Some((host, root_id, finished));
        }
    }
    let script = if reply.is_some() { "__kDispatch(1)" } else { "__kGetEnv(); __kWfResume();" };
    let isolate = crate::heap::isolate_of(&mut runtime);
    unsafe { (*isolate).enter() };
    let dispatched = runtime.execute_script("<katsudou_dispatch>", script);
    unsafe { (*isolate).exit() };
    if let Err(error) = dispatched {
        eprintln!("{name}: dispatch failed: {error}");
        if let Some((host, root_id, finished)) = root.take() {
            finished.set(true);
            host.finish_root(&root_id, false);
        }
        if let Some(reply) = reply.take() {
            let _ = reply.send(Err(error.to_string()));
        }
        return;
    }
    let cap = crate::heap::cap();
    let active = runtime.op_state().borrow().borrow::<crate::workflow::WfActive>().0.clone();
    let mut replied = reply.is_none();
    let sleep = tokio::time::sleep(cap);
    tokio::pin!(sleep);
    loop {
        tokio::select! {
            answer = async { inner.as_mut().unwrap().await }, if inner.is_some() => {
                inner = None;
                if let Some((host, root_id, finished)) = root.take() {
                    finished.set(true);
                    host.finish_root(&root_id, matches!(answer, Ok(Ok(_))));
                }
                if let Some(reply) = reply.take() {
                    let _ = reply.send(answer.unwrap_or_else(|_| Err("worker produced no response".to_string())));
                }
                replied = true;
                sleep.as_mut().reset(tokio::time::Instant::now() + cap);
            }
            result = crate::heap::Entered::new(isolate, runtime.run_event_loop(PollEventLoopOptions::default())) => {
                if let Err(error) = result {
                    eprintln!("{name}: event loop error: {error}");
                }
                break;
            }
            _ = &mut sleep, if replied => {
                if active.get() > 0 {
                    sleep.as_mut().reset(tokio::time::Instant::now() + cap);
                } else {
                    break;
                }
            }
        }
    }
    // The event loop can go idle in the same poll that the answer arrives, so read it before deciding.
    let late = inner.take().map(|mut rx| rx.try_recv());
    if let Some((host, root_id, finished)) = root.take() {
        finished.set(true);
        host.finish_root(&root_id, matches!(late, Some(Ok(Ok(_)))));
    }
    if let (Some(reply), Some(late)) = (reply.take(), late) {
        let _ = reply.send(match late {
            Ok(answer) => answer,
            Err(_) => Err("worker produced no response".to_string()),
        });
    }
}

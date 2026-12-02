//! Fresh heaps. Every invocation runs in its own JsRuntime, so module globals, class instances and timers never carry
//! over. A V8 startup snapshot holds only the bootstrap (deno_core extensions, node polyfills, katsudou globals), which is
//! the same for every bundle; each invocation restores it and then evaluates the user module itself, so a module-level
//! `Date.now()` or `crypto.randomUUID()` is that invocation's value. A V8 code cache for the module source (see worker.rs)
//! keeps that evaluation cheap. If the snapshot cannot be built, every heap of the process is started cold.
use crate::AnyError;
use crate::node::ported::worker::WorkerConfig;
use deno_core::{JsRuntime, JsRuntimeForSnapshot, OpState};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

/// How long a heap may live after its reply before it is disposed (its event loop may drain earlier).
pub(crate) fn cap() -> Duration {
    if cfg!(debug_assertions) {
        if let Some(ms) = std::env::var("KATSUDOU_INVOCATION_CAP_MS").ok().and_then(|v| v.parse::<u64>().ok()) {
            return Duration::from_millis(ms);
        }
    }
    Duration::from_secs(30)
}

/// Where the snapshot child writes its blob; main sets it to the data dir.
static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

pub(crate) fn set_data_dir(dir: &Path) {
    let _ = DATA_DIR.set(dir.to_path_buf());
}

/// The bootstrap snapshot is built once per process, in a child process, and every heap of the process waits for that one
/// outcome. V8 shares one read-only heap per process, so a process must not mix isolates made from the default snapshot
/// with isolates made from a custom one (restoring the latter aborts); the choice is made once and kept: Some(blob) for
/// every heap, or None (cold heaps, deadline passed or build failed) for every heap.
static BOOT: tokio::sync::OnceCell<Option<&'static [u8]>> = tokio::sync::OnceCell::const_new();

/// Fixes the process on cold heaps. Actor isolates (isolate.rs) start from V8's default snapshot, so a process that hosts
/// them must not restore the bootstrap blob in worker heaps.
pub(crate) fn cold_for_all() {
    let _ = BOOT.set(None);
}

fn deadline() -> Duration {
    if cfg!(debug_assertions) {
        if let Some(ms) = std::env::var("KATSUDOU_SNAPSHOT_DEADLINE_MS").ok().and_then(|v| v.parse::<u64>().ok()) {
            return Duration::from_millis(ms);
        }
    }
    Duration::from_secs(30)
}

/// The snapshot, or None when it could not be built; concurrent callers share one build (nothing holds a lock across it).
async fn snapshot() -> Option<&'static [u8]> {
    *BOOT
        .get_or_init(|| async {
            let (tx, rx) = tokio::sync::oneshot::channel();
            let spawned = std::thread::Builder::new().name("katsudou-snapshot".into()).spawn(move || {
                let _ = tx.send(build());
            });
            let built = match spawned {
                Ok(_) => rx.await.unwrap_or_else(|_| Err("the snapshot thread ended".to_string())),
                Err(e) => Err(format!("cannot start the snapshot thread: {e}")),
            };
            match built {
                Ok(data) => Some(data),
                Err(reason) => {
                    eprintln!("katsudou: snapshot unavailable ({reason}); using a cold heap per invocation");
                    None
                }
            }
        })
        .await
}

/// Snapshots in a child process: V8 aborts the whole process (not a panic) on a heap it cannot serialize. The child is this
/// binary re-executed with the hidden `__snapshot` argument; a non-zero exit, a signal or the deadline means no snapshot.
fn build() -> Result<&'static [u8], String> {
    let root = DATA_DIR.get().cloned().unwrap_or_else(std::env::temp_dir).join("snapshots");
    std::fs::create_dir_all(&root).map_err(|e| format!("cannot create {}: {e}", root.display()))?;
    let out = root.join(format!("{}.blob", std::process::id()));
    let log = root.join(format!("{}.log", std::process::id()));
    let exe = std::env::current_exe().map_err(|e| format!("cannot find the katsudou binary: {e}"))?;
    let sink = || std::fs::File::create(&log).map_err(|e| format!("cannot create {}: {e}", log.display()));
    let mut child = std::process::Command::new(exe)
        .arg("__snapshot")
        .arg(&out)
        .stdin(std::process::Stdio::null())
        .stdout(sink()?)
        .stderr(sink()?)
        .spawn()
        .map_err(|e| format!("cannot start the snapshot process: {e}"))?;
    let limit = deadline();
    let started = std::time::Instant::now();
    let result = loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if status.success() {
                    break std::fs::read(&out).map_err(|e| format!("the snapshot process wrote no blob: {e}"));
                }
                let text = std::fs::read_to_string(&log).unwrap_or_default();
                let detail = text.lines().find(|l| l.contains("not serialized")).map(|l| l.split(") ").last().unwrap_or(l)).or_else(|| text.lines().rev().find(|l| !l.trim().is_empty())).unwrap_or("").trim();
                let how = match status.code() {
                    Some(code) => format!("exited with {code}"),
                    None => format!("was killed ({status})"),
                };
                break Err(if detail.is_empty() { format!("the snapshot process {how}") } else { format!("the snapshot process {how}: {detail}") });
            }
            Ok(None) if started.elapsed() > limit => {
                let _ = child.kill();
                let _ = child.wait();
                break Err(format!("snapshot build timed out after {} ms; the snapshot process was killed", limit.as_millis()));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(25)),
            Err(e) => break Err(format!("cannot wait for the snapshot process: {e}")),
        }
    };
    let _ = std::fs::remove_file(&out);
    let _ = std::fs::remove_file(&log);
    Ok(Box::leak(result?.into_boxed_slice()))
}

/// Entry of the hidden `__snapshot OUT` argument: snapshots the bootstrap in this process and writes the blob to OUT.
/// Any failure is a non-zero exit.
pub(crate) async fn snapshot_child(args: Vec<String>) -> Result<(), AnyError> {
    let Some(out) = args.first() else { return Err("usage: __snapshot OUT".into()) };
    if cfg!(debug_assertions) {
        if let Some(ms) = std::env::var("KATSUDOU_SNAPSHOT_DELAY_MS").ok().and_then(|v| v.parse::<u64>().ok()) {
            tokio::time::sleep(Duration::from_millis(ms)).await;
        }
    }
    let data = build_in_process().await?;
    std::fs::write(out, data)?;
    Ok(())
}

async fn build_in_process() -> Result<Vec<u8>, String> {
    let mut runtime = JsRuntimeForSnapshot::new(crate::worker::options(None));
    crate::worker::put_state(&mut runtime.op_state().borrow_mut(), WorkerConfig { vars: Default::default(), assets_dir: None }, None);
    crate::worker::bootstrap(&mut runtime).map_err(|e| e.to_string())?;
    // Timers and ops live outside the V8 heap; a snapshot taken while any is pending would silently drop them.
    let pending = std::future::poll_fn(|cx| {
        std::task::Poll::Ready(match runtime.poll_event_loop(cx, Default::default()) {
            std::task::Poll::Pending => Ok(true),
            std::task::Poll::Ready(Ok(())) => Ok(false),
            std::task::Poll::Ready(Err(error)) => Err(error.to_string()),
        })
    })
    .await?;
    if pending {
        return Err("the bootstrap left timers or ops pending".to_string());
    }
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| runtime.snapshot().to_vec()))
        .map_err(|_| "V8 could not serialize the heap".to_string())
}

/// V8 keeps a per-thread stack of entered isolates, and a heap that is not on top cannot run. Heaps are returned
/// exited; every use enters and leaves again (`Heap::in_isolate`, `Entered`), so many may be alive on one thread.
pub(crate) fn isolate_of(runtime: &mut JsRuntime) -> *const deno_core::v8::Isolate {
    let isolate: &deno_core::v8::Isolate = runtime.v8_isolate();
    isolate as *const _
}

/// Owns a heap that is exited between uses and enters it again to drop it.
pub(crate) struct Owned(std::mem::ManuallyDrop<JsRuntime>);

impl Owned {
    pub(crate) fn new(runtime: JsRuntime) -> Self {
        Owned(std::mem::ManuallyDrop::new(runtime))
    }

    /// The heap without the enter-on-drop guard, for the success path.
    pub(crate) fn into_inner(self) -> JsRuntime {
        let mut guard = std::mem::ManuallyDrop::new(self);
        unsafe { std::mem::ManuallyDrop::take(&mut guard.0) }
    }
}

impl std::ops::Deref for Owned {
    type Target = JsRuntime;
    fn deref(&self) -> &JsRuntime {
        &self.0
    }
}

impl std::ops::DerefMut for Owned {
    fn deref_mut(&mut self) -> &mut JsRuntime {
        &mut self.0
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        unsafe {
            self.0.v8_isolate().enter();
            std::mem::ManuallyDrop::drop(&mut self.0);
        }
    }
}

/// A future whose every poll runs with its isolate entered.
pub(crate) struct Entered<F> {
    isolate: *const deno_core::v8::Isolate,
    future: std::pin::Pin<Box<F>>,
}

impl<F: std::future::Future> Entered<F> {
    pub(crate) fn new(isolate: *const deno_core::v8::Isolate, future: F) -> Self {
        Entered { isolate, future: Box::pin(future) }
    }
}

impl<F: std::future::Future> std::future::Future for Entered<F> {
    type Output = F::Output;
    fn poll(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<F::Output> {
        let isolate = self.isolate;
        unsafe { (*isolate).enter() };
        let out = self.future.as_mut().poll(cx);
        unsafe { (*isolate).exit() };
        out
    }
}

/// A new heap with the bundle loaded and no invocation run yet. `install` puts the per-heap state of the caller.
pub(crate) async fn fresh(
    dir: &PathBuf,
    main: &PathBuf,
    config: WorkerConfig,
    store: Option<crate::workflow::WorkflowStore>,
    install: &dyn Fn(&mut OpState),
) -> Result<JsRuntime, AnyError> {
    let (entry, code) = crate::worker::entry(dir, main)?;
    let data = snapshot().await;
    let mut runtime = JsRuntime::new(crate::worker::options(data));
    unsafe { runtime.v8_isolate().exit() };
    crate::worker::put_state(&mut runtime.op_state().borrow_mut(), config, store);
    install(&mut runtime.op_state().borrow_mut());
    let iso = isolate_of(&mut runtime);
    // The heap is exited; dropping it bare aborts the process, so a failed load enters it first.
    let mut runtime = Owned::new(runtime);
    if data.is_some() {
        Entered::new(iso, crate::worker::load_entry(&mut runtime, &entry, code)).await?;
    } else {
        Entered::new(iso, crate::worker::load(&mut runtime, &entry, code)).await?;
    }
    Ok(runtime.into_inner())
}

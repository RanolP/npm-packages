//! The test heap's host side: length-prefixed frames over the process's stdin and stdout. The ops live in their own
//! extension so production heaps never carry them.
//!
//! Frame: u32 little-endian payload length, then the payload. `op_k_test_frame_read` resolves to a buffer whose first
//! byte is 1 for a frame (payload follows) or 0 for end of input, which keeps an empty frame distinct from EOF.

mod loader;

use crate::AnyError;
use crate::host::Host;
use crate::invocation::RootBinding;
use deno_core::{JsRuntime, ModuleSpecifier, OpState, PollEventLoopOptions, extension, op2};
use deno_error::JsErrorBox;
use std::cell::{Cell, RefCell};
use std::io::{Read, Write};
use std::os::fd::FromRawFd;
use std::rc::Rc;
use std::sync::Arc;
use tokio::sync::{Mutex, mpsc};

struct Frames {
    out: RefCell<std::fs::File>,
    input: Rc<Mutex<mpsc::UnboundedReceiver<Vec<u8>>>>,
    host: Arc<Host>,
}

/// Keeps the original stdout for frames and points fd 1 at stderr, so any other write to stdout cannot corrupt the
/// stream. Call before the host prints anything.
pub(crate) fn claim_stdout() -> std::io::Result<std::fs::File> {
    unsafe {
        let frame_fd = libc::dup(1);
        if frame_fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        if libc::dup2(2, 1) < 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(std::fs::File::from_raw_fd(frame_fd))
    }
}

fn spawn_stdin_reader() -> mpsc::UnboundedReceiver<Vec<u8>> {
    let (sender, receiver) = mpsc::unbounded_channel();
    std::thread::spawn(move || {
        let mut stdin = std::io::stdin().lock();
        loop {
            let mut length = [0u8; 4];
            if stdin.read_exact(&mut length).is_err() {
                return;
            }
            let mut payload = vec![0u8; u32::from_le_bytes(length) as usize];
            if stdin.read_exact(&mut payload).is_err() {
                return;
            }
            if sender.send(payload).is_err() {
                return;
            }
        }
    });
    receiver
}

fn frames(state: &OpState) -> &Frames {
    state.borrow::<Frames>()
}

#[op2(fast)]
fn op_k_test_frame_write(state: &mut OpState, #[buffer] bytes: &[u8]) -> Result<(), JsErrorBox> {
    let mut out = frames(state).out.borrow_mut();
    let mut frame = Vec::with_capacity(bytes.len() + 4);
    frame.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    frame.extend_from_slice(bytes);
    out.write_all(&frame).and_then(|_| out.flush()).map_err(JsErrorBox::from_err)
}

#[op2]
#[buffer]
async fn op_k_test_frame_read(state: Rc<RefCell<OpState>>) -> Vec<u8> {
    let input = frames(&state.borrow()).input.clone();
    let next = input.lock().await.recv().await;
    match next {
        Some(mut payload) => {
            payload.insert(0, 1);
            payload
        }
        None => vec![0],
    }
}

#[op2(fast)]
fn op_k_test_root_begin(state: &mut OpState, #[string] app_id: String) {
    let host = frames(state).host.clone();
    let mut id = [0u8; 16];
    let mut seed = [0u8; 32];
    crate::invocation::os_random(&mut id);
    crate::invocation::os_random(&mut seed);
    let root_id: String = id.iter().map(|byte| format!("{byte:02x}")).collect();
    state.put(RootBinding {
        host,
        app_id,
        root_id,
        seed,
        seq: Rc::new(Cell::new(0)),
        finished: Rc::new(Cell::new(false)),
        staged: Rc::new(Cell::new(false)),
    });
}

#[op2(fast)]
fn op_k_test_root_end(state: &mut OpState, ok: bool) {
    if let Some(root) = state.try_borrow::<RootBinding>() {
        root.finished.set(true);
        root.host.finish_root(&root.root_id, ok);
    }
}

#[op2]
#[buffer]
fn op_k_test_read_file(#[string] path: String) -> Result<Vec<u8>, JsErrorBox> {
    std::fs::read(&path).map_err(JsErrorBox::from_err)
}

/// [kind, size, mtimeMs] with kind 1 for a file and 2 for a directory; empty when the path does not exist.
#[op2]
#[serde]
fn op_k_test_stat(#[string] path: String) -> Vec<f64> {
    match std::fs::metadata(&path) {
        Ok(meta) => {
            let kind = if meta.is_dir() { 2.0 } else { 1.0 };
            let mtime = meta.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0.0, |d| d.as_secs_f64() * 1000.0);
            vec![kind, meta.len() as f64, mtime]
        }
        Err(_) => Vec::new(),
    }
}

#[op2]
#[string]
fn op_k_test_realpath(#[string] path: String) -> Result<String, JsErrorBox> {
    std::fs::canonicalize(&path).map(|real| real.to_string_lossy().into_owned()).map_err(JsErrorBox::from_err)
}

#[op2]
#[string]
fn op_k_test_cwd() -> String {
    std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Milliseconds on a monotonic clock, measured from the first call.
#[op2(fast)]
fn op_k_test_now() -> f64 {
    static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    START.get_or_init(std::time::Instant::now).elapsed().as_secs_f64() * 1000.0
}

/// The real file a require() or import of the specifier names from a directory; empty for a builtin.
#[op2]
#[string]
fn op_k_test_resolve(#[string] specifier: String, #[string] from_dir: String, require: bool) -> Result<String, JsErrorBox> {
    match loader::resolve_path(&specifier, std::path::Path::new(&from_dir), require).map_err(JsErrorBox::generic)? {
        Some(path) => Ok(path.to_string_lossy().into_owned()),
        None => Ok(String::new()),
    }
}

extension!(
    katsudou_test_stdio,
    ops = [
        op_k_test_frame_write,
        op_k_test_frame_read,
        op_k_test_root_begin,
        op_k_test_root_end,
        op_k_test_read_file,
        op_k_test_stat,
        op_k_test_realpath,
        op_k_test_cwd,
        op_k_test_now,
        op_k_test_resolve,
    ]
);

/// Evaluates the entry module in a heap that also carries the frame ops, then drives it until its promise settles.
pub(crate) async fn run(host: Arc<Host>, frame_out: std::fs::File, entry: &str) -> Result<(), AnyError> {
    let path = std::fs::canonicalize(entry)?;
    let specifier = ModuleSpecifier::from_file_path(&path).map_err(|_| "--entry must be a file path")?;
    let code = std::fs::read_to_string(&path)?;
    let mut options = crate::worker::options(None);
    options.extensions.push(katsudou_test_stdio::init());
    options.module_loader = Some(Rc::new(loader::TestLoader));
    let mut runtime = JsRuntime::new(options);
    crate::worker::put_state(
        &mut runtime.op_state().borrow_mut(),
        crate::node::ported::worker::WorkerConfig { vars: Default::default(), assets_dir: None },
        None,
    );
    runtime.op_state().borrow_mut().put(Frames { out: RefCell::new(frame_out), input: Rc::new(Mutex::new(spawn_stdin_reader())), host });
    crate::worker::bootstrap(&mut runtime)?;
    runtime.execute_script("ktest:prelude", loader::PRELUDE)?;
    let module = runtime.load_main_es_module_from_code(&specifier, code).await?;
    let evaluated = runtime.mod_evaluate(module);
    runtime.with_event_loop_promise(evaluated, PollEventLoopOptions::default()).await?;
    // The module promise reports a throwing entry as settled and rethrows it as an unhandled rejection, which only
    // the event loop surfaces; one non-blocking poll turns it into an error.
    std::future::poll_fn(|cx| match runtime.poll_event_loop(cx, PollEventLoopOptions::default()) {
        std::task::Poll::Ready(result) => std::task::Poll::Ready(result),
        std::task::Poll::Pending => std::task::Poll::Ready(Ok(())),
    })
    .await?;
    Ok(())
}

//! Limits on an isolate of an app: the size of its V8 heap, how long its JavaScript may run without returning to
//! the event loop, and how long one actor action may take. An isolate that goes over one is terminated; what
//! replaces it is up to its owner.

use deno_core::{JsRuntime, v8};
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, Weak};
use std::time::{Duration, Instant};

/// A deploy's `limits`. A limit it leaves out is the Workers one: 128 MiB of memory per isolate, and 30 s, the
/// default CPU time per request, of JavaScript at once. An actor action may take an hour. `null` turns a limit off.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Limits {
    /// The most V8 heap the isolate may use, in MiB.
    #[serde(default = "workers_heap_mb")]
    pub heap_mb: Option<u64>,
    /// The longest the isolate's JavaScript may run at once without awaiting, in milliseconds.
    #[serde(default = "workers_block_ms")]
    pub block_ms: Option<u64>,
    /// The longest one actor action may take, awaiting included, in milliseconds.
    #[serde(default = "hour_action_ms")]
    pub action_ms: Option<u64>,
}

fn workers_heap_mb() -> Option<u64> {
    Some(128)
}

fn workers_block_ms() -> Option<u64> {
    Some(30_000)
}

fn hour_action_ms() -> Option<u64> {
    Some(3_600_000)
}

impl Default for Limits {
    fn default() -> Self {
        Limits { heap_mb: workers_heap_mb(), block_ms: workers_block_ms(), action_ms: hour_action_ms() }
    }
}

impl Limits {
    /// No limits, for the actor isolates of tests.
    pub const NONE: Limits = Limits { heap_mb: None, block_ms: None, action_ms: None };

    pub fn check(&self) -> Result<(), String> {
        if self.heap_mb == Some(0) || self.block_ms == Some(0) || self.action_ms == Some(0) {
            return Err("A limit must be above 0".to_owned());
        }
        Ok(())
    }

    /// The create params of an isolate under these limits.
    pub fn create_params(&self) -> Option<v8::CreateParams> {
        self.heap_mb.map(|mb| v8::CreateParams::default().heap_limits(0, (mb as usize) << 20))
    }
}

static ORIGIN: LazyLock<Instant> = LazyLock::new(Instant::now);
static WATCHED: LazyLock<Mutex<Vec<Weak<Watch>>>> = LazyLock::new(|| {
    std::thread::Builder::new()
        .name("days-watchdog".to_owned())
        .spawn(watchdog)
        .expect("start the days watchdog thread");
    Mutex::default()
});

/// How often the watchdog looks at the isolates it watches.
const TICK: Duration = Duration::from_millis(5);

fn now() -> u64 {
    ORIGIN.elapsed().as_millis() as u64 + 1
}

struct Watch {
    handle: v8::IsolateHandle,
    block: Option<u64>,
    /// When the isolate's JavaScript started to run, from `now()`, or 0 while it waits.
    busy_since: AtomicU64,
    exceeded: Mutex<Option<String>>,
}

impl Watch {
    fn kill(&self, reason: String) {
        self.exceeded.lock().expect("exceeded").get_or_insert(reason);
        self.handle.terminate_execution();
    }
}

fn watchdog() {
    loop {
        std::thread::sleep(TICK);
        let watched: Vec<Arc<Watch>> = {
            let mut watched = WATCHED.lock().expect("watched");
            watched.retain(|watch| watch.strong_count() > 0);
            watched.iter().filter_map(Weak::upgrade).collect()
        };
        let now = now();
        for watch in watched {
            let since = watch.busy_since.load(Ordering::Relaxed);
            if let Some(block) = watch.block
                && since != 0
                && now - since > block
            {
                watch.kill(format!("its JavaScript ran for over {block} ms without awaiting"));
            }
        }
    }
}

/// Holds an isolate to its limits until dropped. JavaScript counts as running inside `run` and `timed` only, so
/// every entry into the isolate goes through one of them.
pub struct Guard {
    watch: Arc<Watch>,
}

impl Guard {
    /// Watches `runtime`, which was created with `limits.create_params()`.
    pub fn new(runtime: &mut JsRuntime, limits: Limits) -> Guard {
        let watch = Arc::new(Watch {
            handle: runtime.v8_isolate().thread_safe_handle(),
            block: limits.block_ms,
            busy_since: AtomicU64::new(0),
            exceeded: Mutex::default(),
        });
        if let Some(mb) = limits.heap_mb {
            let near = watch.clone();
            runtime.add_near_heap_limit_callback(move |current, _initial| {
                near.kill(format!("its heap went over {mb} MiB"));
                // Room to unwind the termination; the isolate is dropped right after.
                current + current / 2
            });
        }
        if limits.block_ms.is_some() {
            WATCHED.lock().expect("watched").push(Arc::downgrade(&watch));
        }
        Guard { watch }
    }

    /// Terminates the isolate for `reason`, unless it was already.
    pub fn kill(&self, reason: String) {
        self.watch.kill(reason);
    }

    /// Why the isolate was terminated, once it was.
    pub fn exceeded(&self) -> Option<String> {
        self.watch.exceeded.lock().expect("exceeded").clone()
    }

    /// Runs `work`, which runs JavaScript, as running.
    pub fn run<R>(&self, work: impl FnOnce() -> R) -> R {
        let entered = self.watch.busy_since.compare_exchange(0, now(), Ordering::Relaxed, Ordering::Relaxed).is_ok();
        let result = work();
        if entered {
            self.watch.busy_since.store(0, Ordering::Relaxed);
        }
        result
    }

    /// Awaits `future`, counting each of its polls as running.
    pub async fn timed<F: Future>(&self, future: F) -> F::Output {
        let mut future = std::pin::pin!(future);
        std::future::poll_fn(|cx| self.run(|| future.as_mut().poll(cx))).await
    }
}

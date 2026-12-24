//! Limits on an isolate of an app: how much memory it may use, how much CPU time its JavaScript may use without
//! returning to the event loop, and how long one actor action may take. An isolate that goes over one is terminated; what
//! replaces it is up to its owner.

use deno_core::{JsRuntime, v8};
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, Weak};
use std::time::Duration;

/// A deploy's `limits`. A limit it leaves out is the Workers one: 128 MiB of memory per isolate, and 30 s, the
/// default CPU time per request, of JavaScript at once. An actor action may take an hour. `null` turns a limit off.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Limits {
    /// The most memory the isolate may use, in MiB: its V8 heap, and the memory of its ArrayBuffers and
    /// WebAssembly memories, which lives outside the heap.
    #[serde(default = "workers_heap_mb")]
    pub heap_mb: Option<u64>,
    /// The longest the isolate's JavaScript may run at once without awaiting, in milliseconds of its thread's CPU
    /// time: time it waits, such as for the disk in a synchronous call, does not count.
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

    /// Makes `heapMb` hold what an isolate keeps outside its V8 heap too, such as the memory of its ArrayBuffers:
    /// V8 then collects garbage as their sum nears the limit, and calls the near-heap-limit callback once it reaches
    /// it. The flags hold every isolate of the process, so this runs before the first one is made.
    pub fn count_external_memory() {
        v8::V8::set_flags_from_string("--enforce-global-heap-limit --maximum-global-heap-limit-factor=1");
    }

    /// The create params of an isolate under these limits.
    pub fn create_params(&self) -> Option<v8::CreateParams> {
        self.heap_mb.map(|mb| v8::CreateParams::default().heap_limits(0, (mb as usize) << 20))
    }
}

static WATCHED: LazyLock<Mutex<Vec<Weak<Watch>>>> = LazyLock::new(|| {
    std::thread::Builder::new()
        .name("days-watchdog".to_owned())
        .spawn(watchdog)
        .expect("start the days watchdog thread");
    Mutex::default()
});

/// How often the watchdog looks at the isolates it watches.
const TICK: Duration = Duration::from_millis(5);

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
compile_error!("days reads a thread's CPU time on Linux and macOS only");

/// The CPU time one thread has used, which any thread may read. It counts what the thread computes, and none of
/// the time it waits, such as for the disk.
struct ThreadClock(
    #[cfg(target_os = "linux")] libc::clockid_t,
    #[cfg(target_os = "macos")] libc::mach_port_t,
);

impl ThreadClock {
    /// The clock of the calling thread.
    fn current() -> ThreadClock {
        #[cfg(target_os = "linux")]
        {
            let mut clock = 0;
            // SAFETY: `pthread_self` is the calling thread, and `clock` outlives the call.
            let status = unsafe { libc::pthread_getcpuclockid(libc::pthread_self(), &mut clock) };
            assert_eq!(status, 0, "the CPU clock of the calling thread");
            ThreadClock(clock)
        }
        #[cfg(target_os = "macos")]
        // SAFETY: `pthread_self` is the calling thread.
        ThreadClock(unsafe { libc::pthread_mach_thread_np(libc::pthread_self()) })
    }

    /// The CPU time the thread used so far, in microseconds, or `None` once the thread ended.
    fn micros(&self) -> Option<u64> {
        #[cfg(target_os = "linux")]
        {
            let mut time = libc::timespec { tv_sec: 0, tv_nsec: 0 };
            // SAFETY: `time` outlives the call; a clock of an ended thread fails instead of reading.
            let status = unsafe { libc::clock_gettime(self.0, &mut time) };
            (status == 0).then(|| time.tv_sec as u64 * 1_000_000 + time.tv_nsec as u64 / 1_000)
        }
        #[cfg(target_os = "macos")]
        {
            let mut info = std::mem::MaybeUninit::<libc::thread_basic_info>::zeroed();
            let mut count = libc::THREAD_BASIC_INFO_COUNT;
            // SAFETY: `info` holds `count` integers, which the call fills; a port of an ended thread fails.
            let status = unsafe {
                libc::thread_info(self.0, libc::THREAD_BASIC_INFO as libc::thread_flavor_t, info.as_mut_ptr().cast(), &mut count)
            };
            (status == libc::KERN_SUCCESS).then(|| {
                // SAFETY: the call succeeded, so it filled `info`.
                let info = unsafe { info.assume_init() };
                let micros = |time: libc::time_value_t| time.seconds as u64 * 1_000_000 + time.microseconds as u64;
                micros(info.user_time) + micros(info.system_time)
            })
        }
    }
}

struct Watch {
    handle: v8::IsolateHandle,
    /// The longest the isolate's JavaScript may run at once, in microseconds of its thread's CPU time.
    block: Option<u64>,
    /// The CPU clock of the isolate's thread, which runs all of its JavaScript.
    clock: ThreadClock,
    /// The thread's CPU time when the isolate's JavaScript started to run, in microseconds plus 1, or 0 while it
    /// waits.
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
        for watch in watched {
            let since = watch.busy_since.load(Ordering::Relaxed);
            if let Some(block) = watch.block
                && since != 0
                && let Some(now) = watch.clock.micros()
                && now + 1 - since > block
            {
                watch.kill(format!("its JavaScript ran for over {} ms without awaiting", block / 1_000));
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
            block: limits.block_ms.map(|ms| ms * 1_000),
            // The runtime is not `Send`: the thread that makes it runs all of its JavaScript.
            clock: ThreadClock::current(),
            busy_since: AtomicU64::new(0),
            exceeded: Mutex::default(),
        });
        if let Some(mb) = limits.heap_mb {
            let near = watch.clone();
            runtime.add_near_heap_limit_callback(move |current, _initial| {
                near.kill(format!("its memory went over {mb} MiB"));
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
        let now = self.watch.clock.micros().expect("the CPU clock of the running thread") + 1;
        let entered = self.watch.busy_since.compare_exchange(0, now, Ordering::Relaxed, Ordering::Relaxed).is_ok();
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

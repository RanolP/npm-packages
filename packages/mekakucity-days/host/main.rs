//! The days host runs each actor instance in its own V8 isolate on its own thread. It holds no actor rules:
//! the test process owns state, versions, mailboxes and transactions, and talks to the host over one JSON
//! object per line on stdin and stdout.
//!
//! - `{"t":"invoke","id":N,"actor":ID,...}` goes to that actor's isolate, which answers `{"t":"done","id":N,...}`.
//! - An isolate's `op_actor_request` writes `{"t":"req","id":R,"actor":ID,"body":...}`; the test process answers
//!   `{"t":"reply","id":R,...}`.
//! - `{"t":"forget","id":N,"actors":[ID...]}` drops the isolates of those actors and answers
//!   `{"t":"done","id":N,"ok":true}`. A later invoke of one of them gets a fresh isolate.
//!
//! Actor isolates are app isolates (see `host/app.rs`) with another entry: the same extensions, web APIs and
//! `fetch`. The host keeps a few isolates loaded with the bundle ahead of use, so a new actor does not wait for V8 to
//! start and the bundle to run. They start from a V8 snapshot of the extensions and the evaluated bundle, which a
//! child process (`days --snapshot <bundle> <out>`) makes in one pass: V8 runs in snapshotting mode for a whole
//! process.

mod app;
mod limits;
mod outbound;

use app::extensions;
use deno_core::{JsRuntime, JsRuntimeForSnapshot, PollEventLoopOptions, RuntimeOptions, v8};
use limits::{Guard, Limits};
use outbound::Identity;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::error::Error;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

type Output = mpsc::UnboundedSender<String>;

/// How the actor isolates of a bundle are kept: a deploy's `actors`. An app's actors default to 4 isolates loaded
/// ahead of use, an isolate stopped once its actor sat idle for 5 minutes, and at most 128 actor isolates.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Isolates {
    /// Isolates loaded with the bundle and waiting for an actor.
    #[serde(default = "default_pool")]
    pub pool: usize,
    /// How long an actor's isolate stays once nothing runs in it, in milliseconds; `null` keeps it.
    #[serde(default = "default_idle_ms")]
    pub idle_ms: Option<u64>,
    /// The most actors with an isolate at once; the one used longest ago gives its isolate up. `null` for no limit.
    #[serde(default = "default_max_isolates")]
    pub max_isolates: Option<usize>,
    /// How the fetch calls of delivery and timer runs retry, as `@mekakucity/days`' `FetchRetry` takes it; the
    /// app's actor core gets it as `__daysApp.actors.fetchRetry`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetch_retry: Option<FetchRetry>,
}

/// A deploy's `actors.fetchRetry`. Unset fields take the defaults of `@mekakucity/days`.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FetchRetry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retries: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub statuses: Option<Vec<u16>>,
}

fn default_pool() -> usize {
    4
}

fn default_idle_ms() -> Option<u64> {
    Some(300_000)
}

fn default_max_isolates() -> Option<usize> {
    Some(128)
}

impl Default for Isolates {
    fn default() -> Self {
        Isolates { pool: default_pool(), idle_ms: default_idle_ms(), max_isolates: default_max_isolates(), fetch_retry: None }
    }
}

impl Isolates {
    /// For tests: an actor keeps its isolate until the runtime forgets it.
    const KEPT: Isolates = Isolates { pool: 4, idle_ms: None, max_isolates: None, fetch_retry: None };

    pub fn check(&self) -> Result<(), String> {
        if self.idle_ms == Some(0) || self.max_isolates == Some(0) {
            return Err("idleMs and maxIsolates must be above 0".to_owned());
        }
        let statuses = self.fetch_retry.as_ref().and_then(|retry| retry.statuses.as_deref()).unwrap_or_default();
        if let Some(status) = statuses.iter().find(|status| !(400..=599).contains(*status)) {
            return Err(format!("fetchRetry.statuses must be error statuses, 400 to 599, not {status}"));
        }
        Ok(())
    }
}

#[derive(Default)]
struct Requests {
    next: AtomicU64,
    pending: Mutex<HashMap<u64, oneshot::Sender<String>>>,
}

#[derive(Clone)]
struct Link {
    output: Output,
    requests: Arc<Requests>,
}

enum Command {
    /// Hands the isolate to an actor.
    Assign(String),
    Line(String),
}

/// What `__daysApp.boot` gives an isolate: its app's `env` (a JSON object), the directory its `ASSETS` serves, and
/// the identity its `fetch` carries. An app's actor isolates get the app's.
#[derive(Clone)]
pub struct Boot {
    pub vars: String,
    pub assets: Option<PathBuf>,
    pub identity: Identity,
    /// Where the isolate's spans and logs go, when the config of `days --apps` sets `telemetry`.
    pub telemetry: Option<extensions::Telemetry>,
}

impl Boot {
    /// For the actor isolates of `days --bundle`: the `env` that `DAYS_ACTOR_ENV` holds as a JSON object of
    /// strings (none when it is unset), no `ASSETS` and no outbound headers.
    fn bundle() -> Result<Self, Box<dyn Error>> {
        let vars = match std::env::var("DAYS_ACTOR_ENV") {
            Ok(text) => {
                let vars: serde_json::Map<String, Value> = serde_json::from_str(&text)
                    .map_err(|error| format!("DAYS_ACTOR_ENV must be a JSON object: {error}"))?;
                if let Some((key, _)) = vars.iter().find(|(_, value)| !value.is_string()) {
                    return Err(format!("DAYS_ACTOR_ENV.{key} must be a string").into());
                }
                Value::Object(vars).to_string()
            }
            Err(_) => "{}".to_owned(),
        };
        Ok(Boot { vars, assets: None, identity: Identity::new(&[]).expect("no outbound rules"), telemetry: None })
    }

    /// Boots an app isolate, with `actors` when its deploy runs actors, or an actor isolate.
    pub fn script(&self, actors: Option<&Isolates>) -> String {
        let assets = json!(self.assets.as_ref().map(|assets| assets.to_string_lossy()));
        let actors = json!(actors.map(|actors| json!({ "fetchRetry": actors.fetch_retry })));
        format!("globalThis.__daysApp.boot({}, {assets}, {actors})", self.vars)
    }
}

/// Sends an actor isolate's requests to the runtime, as the actor the isolate was assigned to.
struct IsolateLink {
    link: Link,
    actor: Rc<RefCell<String>>,
}

impl extensions::ActorLink for IsolateLink {
    fn request(&self, body: String) -> Pin<Box<dyn Future<Output = Result<String, String>>>> {
        let link = self.link.clone();
        let actor = serde_json::to_string(&*self.actor.borrow());
        Box::pin(async move {
            let actor = actor.map_err(|error| error.to_string())?;
            let id = link.requests.next.fetch_add(1, Ordering::Relaxed);
            let (sender, receiver) = oneshot::channel();
            link.requests.pending.lock().expect("request table").insert(id, sender);
            link.output
                .send(format!("{{\"t\":\"req\",\"id\":{id},\"actor\":{actor},\"body\":{body}}}"))
                .map_err(|_| "days host output is closed".to_owned())?;
            receiver.await.map_err(|_| "days host dropped the request".to_owned())
        })
    }
}

/// What an actor isolate starts from: a snapshot of deno's web APIs and the evaluated bundle, made in one pass,
/// or the app snapshot, on which it evaluates the bundle source.
#[derive(Clone)]
enum Start {
    Snapshot(&'static [u8]),
    Source(Arc<str>),
}

/// An actor isolate loaded with the bundle, and the actor it hosts once assigned one.
type Loaded = (JsRuntime, Guard, Rc<RefCell<String>>);

fn load(start: &Start, link: Link, boot: &Boot, limits: Limits) -> Result<Loaded, Box<dyn Error>> {
    let mut runtime = JsRuntime::try_new(RuntimeOptions {
        extensions: extensions::extensions(),
        startup_snapshot: Some(match start {
            Start::Snapshot(snapshot) => snapshot,
            Start::Source(_) => app::SNAPSHOT,
        }),
        create_params: limits.create_params(),
        ..Default::default()
    })?;
    let actor = Rc::new(RefCell::new(String::new()));
    {
        let state = runtime.op_state();
        let mut state = state.borrow_mut();
        let link: extensions::SharedActorLink = Rc::new(IsolateLink { link, actor: actor.clone() });
        state.put(link);
        state.put(app::fetcher(boot.identity.clone())?);
        if let Some(telemetry) = &boot.telemetry {
            state.put(telemetry.clone());
        }
    }
    let guard = Guard::new(&mut runtime, limits);
    let evaluated = guard.run(|| -> Result<(), Box<dyn Error>> {
        runtime.execute_script("<days:boot>", boot.script(None))?;
        if let Start::Source(bundle) = start {
            runtime.execute_script("<days:bundle>", bundle.to_string())?;
        }
        Ok(())
    });
    if let Err(error) = evaluated {
        return Err(guard.exceeded().map_or(error, |reason| format!("The actor bundle stopped: {reason}").into()));
    }
    Ok((runtime, guard, actor))
}

/// Counts the timers the bundle leaves running while it loads, which a snapshot cannot keep: their wheel lives
/// outside the heap. `__daysLiveTimers()` answers the count and puts the timer functions back.
const COUNT_TIMERS: &str = r#"(() => {
  const live = new Set();
  const originals = { setTimeout, setInterval, clearTimeout, clearInterval };
  const set = (start, repeat) => (callback, ...rest) => {
    const id = start((...args) => {
      if (!repeat) live.delete(id);
      return callback(...args);
    }, ...rest);
    live.add(id);
    return id;
  };
  const clear = (stop) => (id) => {
    live.delete(id);
    return stop(id);
  };
  globalThis.setTimeout = set(originals.setTimeout, false);
  globalThis.setInterval = set(originals.setInterval, true);
  globalThis.clearTimeout = clear(originals.clearTimeout);
  globalThis.clearInterval = clear(originals.clearInterval);
  globalThis.__daysLiveTimers = () => {
    Object.assign(globalThis, originals);
    delete globalThis.__daysLiveTimers;
    return live.size;
  };
})()"#;

/// `days --snapshot <bundle> <out>`: writes to `out` a V8 snapshot of the isolate extensions and the evaluated
/// bundle, made in one pass from nothing. A snapshot of the bundle on top of the app snapshot crashes V8.
fn write_snapshot(bundle: &str, out: &str) -> Result<(), Box<dyn Error>> {
    let mut runtime = JsRuntimeForSnapshot::try_new(RuntimeOptions { extensions: extensions::extensions(), ..Default::default() })?;
    runtime.execute_script("<days:timers>", COUNT_TIMERS)?;
    runtime.execute_script("<days:bundle>", std::fs::read_to_string(bundle)?)?;
    let timers = runtime.execute_script("<days:timers>", "globalThis.__daysLiveTimers()")?;
    let timers = {
        deno_core::scope!(scope, runtime);
        v8::Local::new(scope, timers).integer_value(scope).unwrap_or(0)
    };
    if timers > 0 {
        return Err(format!("the actor modules leave {timers} timer(s) running when they load").into());
    }
    std::fs::write(out, runtime.snapshot())?;
    Ok(())
}

/// The snapshot of `bundle`, made in a child process unless an earlier host made it or found it impossible.
/// Both outcomes are kept next to the bundle, so a bundle is snapshotted once however many hosts load it.
fn start_for(bundle: &str) -> Result<Start, Box<dyn Error>> {
    let out = format!("{bundle}.snapshot");
    let refused = format!("{bundle}.nosnapshot");
    let exists = |path: &str| std::path::Path::new(path).exists();
    if !exists(&out) && !exists(&refused) {
        // Hosts that start together each make one; the rename keeps whole files only.
        let partial = format!("{out}.{}", std::process::id());
        let status = std::process::Command::new(std::env::current_exe()?)
            .args(["--snapshot", bundle, &partial])
            .stdout(std::process::Stdio::null())
            .status()?;
        if status.success() {
            std::fs::rename(&partial, &out)?;
        } else {
            let _ = std::fs::remove_file(&partial);
            std::fs::write(&refused, status.to_string())?;
        }
    }
    if exists(&out) {
        return Ok(Start::Snapshot(Box::leak(std::fs::read(&out)?.into_boxed_slice())));
    }
    eprintln!("days: the actor bundle cannot be snapshotted, so every isolate evaluates it");
    Ok(Start::Source(Arc::from(std::fs::read_to_string(bundle)?)))
}

/// Runs one invoke line through `globalThis.__days.handle`, which answers with the whole `done` line.
async fn handle(runtime: &mut JsRuntime, line: &str) -> Result<String, Box<dyn Error>> {
    let call = format!(
        "if (typeof globalThis.__days?.handle !== 'function') throw new Error('The bundle has no days entry'); globalThis.__days.handle({})",
        serde_json::to_string(line)?
    );
    let promise = runtime.execute_script("<days:invoke>", call)?;
    let resolved = runtime.resolve(promise);
    let value = runtime.with_event_loop_promise(resolved, PollEventLoopOptions::default()).await?;
    deno_core::scope!(scope, runtime);
    let local = v8::Local::new(scope, value);
    Ok(local.to_rust_string_lossy(scope))
}

/// A `done` line for an invoke the isolate could not answer, in the codec's Error shape.
fn failure(line: &str, message: &str) -> String {
    let id = serde_json::from_str::<Value>(line).ok().and_then(|value| value.get("id").cloned()).unwrap_or(Value::Null);
    let error = json!({ "t": "e", "v": { "name": "Error", "message": message, "stack": null, "fields": {} } });
    json!({ "t": "done", "id": id, "ok": false, "error": error }).to_string()
}

/// A `done` line for an invoke whose isolate went over its limits and was dropped: an `ActorRuntimeError` whose
/// `isolateLost` tells whether the invoke ran in the dropped isolate (`ran`) or got to it after (`unstarted`).
fn lost(line: &str, reason: &str, ran: bool) -> String {
    let id = serde_json::from_str::<Value>(line).ok().and_then(|value| value.get("id").cloned()).unwrap_or(Value::Null);
    let message = format!("The actor's isolate was stopped: {reason}");
    let lost = if ran { "ran" } else { "unstarted" };
    let error = json!({ "t": "e", "v": { "name": "ActorRuntimeError", "message": message, "stack": null, "fields": { "isolateLost": lost } } });
    json!({ "t": "done", "id": id, "ok": false, "error": error }).to_string()
}

/// Runs an actor isolate until its commands close, it goes over its limits, or its actor sits idle for `idle`: with
/// no invoke running and nothing left in its event loop, such as a timer.
async fn run_actor(
    start: Start,
    link: Link,
    boot: Boot,
    limits: Limits,
    idle: Option<std::time::Duration>,
    loading: Arc<Mutex<()>>,
    mut commands: mpsc::UnboundedReceiver<Command>,
) {
    let output = link.output.clone();
    // One isolate loads at a time, in the order they were started, so the one needed first is not slowed
    // down by the ones loading for later.
    let mut loaded = {
        let _turn = loading.lock().expect("loading lock");
        load(&start, link, &boot, limits).map_err(|error| error.to_string())
    };
    loop {
        let line = match &mut loaded {
            // Timers the actor left running keep firing between invocations.
            Ok((runtime, guard, hosted)) => {
                // An isolate waiting in the pool has no actor to be idle for.
                let idle = idle.filter(|_| !hosted.borrow().is_empty());
                tokio::select! {
                    biased;
                    line = commands.recv() => line,
                    result = guard.timed(runtime.run_event_loop(PollEventLoopOptions::default())) => {
                        if guard.exceeded().is_some() {
                            break;
                        }
                        if let Err(error) = result {
                            eprintln!("days: actor event loop failed: {error}");
                        }
                        match idle {
                            Some(idle) => match tokio::time::timeout(idle, commands.recv()).await {
                                Ok(line) => line,
                                Err(_) => break,
                            },
                            None => commands.recv().await,
                        }
                    }
                }
            }
            Err(_) => commands.recv().await,
        };
        let line = match line {
            None => break,
            Some(Command::Assign(actor)) => {
                if let Ok((_, _, hosted)) = &loaded {
                    hosted.replace(actor);
                }
                continue;
            }
            Some(Command::Line(line)) => line,
        };
        let reply = match &mut loaded {
            Ok((runtime, guard, _)) => {
                let handled = guard.timed(handle(runtime, &line));
                let reply = match limits.action_ms {
                    Some(ms) => tokio::time::timeout(std::time::Duration::from_millis(ms), handled).await.unwrap_or_else(|_| {
                        guard.kill(format!("its action ran for over {ms} ms"));
                        Ok(String::new())
                    }),
                    None => handled.await,
                };
                // The action waits for a promise that nothing left in the isolate can settle. It never ends, and
                // what it changed is still in the actor, so the actor starts again from its last commit.
                if let Err(error) = &reply
                    && error.downcast_ref::<deno_core::error::CoreError>().is_some_and(|error| {
                        matches!(*error.0, deno_core::error::CoreErrorKind::PendingPromiseResolution)
                    })
                {
                    guard.kill("its action awaits a promise that nothing can settle".to_owned());
                }
                match guard.exceeded() {
                    Some(reason) => {
                        // Closed before the answer goes out: the runtime loads the actor again as soon as it reads
                        // it, and the dispatcher must send that to a fresh isolate, not to this one.
                        commands.close();
                        let _ = output.send(lost(&line, &reason, true));
                        break;
                    }
                    None => reply.unwrap_or_else(|error| failure(&line, &error.to_string())),
                }
            }
            Err(error) => failure(&line, &format!("Could not load the actor bundle: {error}")),
        };
        if output.send(reply).is_err() {
            return;
        }
    }
    // Went over its limits or sat idle. The dispatcher sends the actor's next line to a fresh isolate once this
    // closes; lines already sent here get told the isolate is gone, so the runtime starts the actor again from its
    // last commit.
    commands.close();
    while let Some(command) = commands.recv().await {
        if let Command::Line(line) = command {
            let exceeded = loaded.as_ref().ok().and_then(|(_, guard, _)| guard.exceeded());
            let reason = exceeded.unwrap_or_else(|| "its actor was idle".to_owned());
            let _ = output.send(lost(&line, &reason, false));
        }
    }
}

/// Starts an isolate on its own thread. It loads the bundle at once and waits for `Command::Assign`.
fn spawn_isolate(
    start: Start,
    link: Link,
    boot: Boot,
    limits: Limits,
    idle: Option<std::time::Duration>,
    loading: Arc<Mutex<()>>,
) -> Result<mpsc::UnboundedSender<Command>, Box<dyn Error>> {
    let (sender, receiver) = mpsc::unbounded_channel();
    std::thread::Builder::new().name("days-isolate".to_owned()).spawn(move || {
        match tokio::runtime::Builder::new_current_thread().enable_all().build() {
            Ok(runtime) => runtime.block_on(run_actor(start, link, boot, limits, idle, loading, receiver)),
            Err(error) => eprintln!("days: could not start an actor thread: {error}"),
        }
    })?;
    Ok(sender)
}

/// Isolates loading or loaded ahead of use. Taking one starts its replacement.
struct Pool {
    start: Start,
    link: Link,
    boot: Boot,
    limits: Limits,
    isolates: Isolates,
    loading: Arc<Mutex<()>>,
    idle: VecDeque<mpsc::UnboundedSender<Command>>,
}

impl Pool {
    fn new(start: Start, link: Link, boot: Boot, limits: Limits, isolates: Isolates) -> Result<Self, Box<dyn Error>> {
        let mut pool = Pool { start, link, boot, limits, isolates, loading: Arc::new(Mutex::new(())), idle: VecDeque::new() };
        pool.fill()?;
        Ok(pool)
    }

    fn fill(&mut self) -> Result<(), Box<dyn Error>> {
        while self.idle.len() < self.isolates.pool {
            self.idle.push_back(self.spawn()?);
        }
        Ok(())
    }

    fn spawn(&self) -> Result<mpsc::UnboundedSender<Command>, Box<dyn Error>> {
        let idle = self.isolates.idle_ms.map(std::time::Duration::from_millis);
        spawn_isolate(self.start.clone(), self.link.clone(), self.boot.clone(), self.limits, idle, self.loading.clone())
    }

    fn take(&mut self, actor: String) -> Result<mpsc::UnboundedSender<Command>, Box<dyn Error>> {
        let sender = match self.idle.pop_front() {
            Some(sender) => sender,
            None => self.spawn()?,
        };
        sender.send(Command::Assign(actor)).map_err(|_| "isolate thread stopped")?;
        self.fill()?;
        Ok(sender)
    }
}

/// The actor isolates of one actor bundle, driven by the lines of the protocol above. What they answer goes to
/// `output`: stdout for a test process, or the app isolate whose actors they are.
struct Actors {
    pool: Pool,
    /// The isolate of each actor that has one, and when the actor was last used.
    actors: HashMap<String, (mpsc::UnboundedSender<Command>, u64)>,
    uses: u64,
    requests: Arc<Requests>,
    output: Output,
}

impl Actors {
    /// The actor isolates of the bundle at `path`, booted as `boot`, each held to `limits` and kept as `isolates` says. With `snapshot`, they
    /// start from a snapshot of the evaluated bundle; an app's cannot, as V8 aborts when one process deserializes
    /// both the app snapshot and a bundle snapshot.
    fn start(path: &str, snapshot: bool, output: Output, boot: Boot, limits: Limits, isolates: Isolates) -> Result<Self, Box<dyn Error>> {
        let start = if snapshot { start_for(path)? } else { Start::Source(Arc::from(std::fs::read_to_string(path)?)) };
        let requests = Arc::new(Requests::default());
        let pool = Pool::new(start, Link { output: output.clone(), requests: requests.clone() }, boot, limits, isolates)?;
        Ok(Actors { pool, actors: HashMap::new(), uses: 0, requests, output })
    }

    /// Takes an invoke, reply or forget line.
    fn line(&mut self, line: String) -> Result<(), Box<dyn Error>> {
        let envelope: Value = serde_json::from_str(&line)?;
        match envelope.get("t").and_then(Value::as_str) {
            Some("invoke") => {
                let actor = envelope.get("actor").and_then(Value::as_str).ok_or("invoke without an actor")?.to_owned();
                self.uses += 1;
                // An isolate that went over its limits or sat idle closes; the actor's next line goes to a fresh one.
                let mut command = Command::Line(line);
                if let Some((sender, used)) = self.actors.get_mut(&actor).filter(|(sender, _)| !sender.is_closed()) {
                    *used = self.uses;
                    match sender.send(command) {
                        Ok(()) => return Ok(()),
                        Err(mpsc::error::SendError(unsent)) => command = unsent,
                    }
                }
                self.make_room(&actor);
                let sender = self.pool.take(actor.clone())?;
                self.actors.insert(actor, (sender.clone(), self.uses));
                sender.send(command).map_err(|_| "actor thread stopped")?;
            }
            Some("reply") => {
                let id = envelope.get("id").and_then(Value::as_u64).ok_or("reply without an id")?;
                if let Some(sender) = self.requests.pending.lock().expect("request table").remove(&id) {
                    let _ = sender.send(line);
                }
            }
            Some("forget") => {
                for actor in envelope.get("actors").and_then(Value::as_array).ok_or("forget without actors")? {
                    self.actors.remove(actor.as_str().ok_or("forget with a non-string actor")?);
                }
                self.output.send(json!({ "t": "done", "id": envelope.get("id"), "ok": true }).to_string())?;
            }
            _ => return Err(format!("unknown message: {line}").into()),
        }
        Ok(())
    }

    /// Below `maxIsolates`, lets the actor used longest ago give its isolate up for `actor`. Dropping its commands
    /// stops the isolate once it answered what it was sent; the runtime loads the actor again on its next use.
    fn make_room(&mut self, actor: &str) {
        let Some(max) = self.pool.isolates.max_isolates else { return };
        self.actors.retain(|id, (sender, _)| id != actor && !sender.is_closed());
        while self.actors.len() >= max {
            let Some(oldest) = self.actors.iter().min_by_key(|(_, (_, used))| *used).map(|(id, _)| id.clone()) else { break };
            self.actors.remove(&oldest);
        }
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    Limits::count_external_memory();
    let bundle = match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["--bundle", path] => path.to_owned(),
        ["--snapshot", bundle, out] => return write_snapshot(bundle, out),
        ["--apps", config] => return app::run(app::Options::load(config)?).await,
        _ => return Err(format!("usage: days --bundle <file> | days --apps {}", app::Options::USAGE).into()),
    };
    let (output, mut lines_out) = mpsc::unbounded_channel::<String>();
    tokio::spawn(async move {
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

    let mut actors = Actors::start(&bundle, true, output, Boot::bundle()?, Limits::NONE, Isolates::KEPT)?;
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        actors.line(line)?;
    }
    Ok(())
}

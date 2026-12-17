//! The days host runs each actor instance in its own V8 isolate on its own thread. It holds no actor rules:
//! the test process owns state, versions, mailboxes and transactions, and talks to the host over one JSON
//! object per line on stdin and stdout.
//!
//! - `{"t":"invoke","id":N,"actor":ID,...}` goes to that actor's isolate, which answers `{"t":"done","id":N,...}`.
//! - An isolate's `op_days_request` writes `{"t":"req","id":R,"actor":ID,"body":...}`; the test process answers
//!   `{"t":"reply","id":R,...}`.
//! - `{"t":"forget","id":N,"actors":[ID...]}` drops the isolates of those actors and answers
//!   `{"t":"done","id":N,"ok":true}`. A later invoke of one of them gets a fresh isolate.
//!
//! The host keeps a few isolates loaded with the bundle ahead of use, so a new actor does not wait for V8 to
//! start and the bundle to run. Isolates start from a V8 snapshot of the evaluated bundle, which a child
//! process (`days --snapshot <bundle> <out>`) makes: V8 runs in snapshotting mode for a whole process.

mod app;
mod limits;
mod outbound;

use deno_core::{JsRuntime, JsRuntimeForSnapshot, OpState, PollEventLoopOptions, RuntimeOptions, op2, v8};
use deno_error::JsErrorBox;
use limits::{Guard, Limits};
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::error::Error;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

type Output = mpsc::UnboundedSender<String>;

/// Isolates kept loaded and waiting for an actor.
const POOL_SIZE: usize = 4;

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

/// The actor an isolate hosts, set when the pool hands the isolate out.
struct Hosted(String);

enum Command {
    Assign(String),
    Line(String),
}

/// Sends `body` (a JSON value) to the test process and resolves with its whole reply line.
#[op2]
#[string]
async fn op_days_request(state: Rc<RefCell<OpState>>, #[string] body: String) -> Result<String, JsErrorBox> {
    let (link, actor) = {
        let state = state.borrow();
        (state.borrow::<Link>().clone(), serde_json::to_string(&state.borrow::<Hosted>().0).map_err(JsErrorBox::from_err)?)
    };
    let id = link.requests.next.fetch_add(1, Ordering::Relaxed);
    let (sender, receiver) = oneshot::channel();
    link.requests.pending.lock().expect("request table").insert(id, sender);
    link.output
        .send(format!("{{\"t\":\"req\",\"id\":{id},\"actor\":{actor},\"body\":{body}}}"))
        .map_err(|_| JsErrorBox::generic("days host output is closed"))?;
    receiver.await.map_err(|_| JsErrorBox::generic("days host dropped the request"))
}

#[op2(fast)]
fn op_days_random(#[buffer] bytes: &mut [u8]) -> Result<(), JsErrorBox> {
    getrandom::fill(bytes).map_err(|error| JsErrorBox::generic(error.to_string()))
}

deno_core::extension!(
    days_host,
    ops = [op_days_request, op_days_random],
    options = { link: Link },
    state = |state, options| {
        state.put(options.link);
        state.put(Hosted(String::new()));
    },
);

/// What an isolate starts from: a snapshot of the evaluated bundle, or the bundle source to evaluate.
#[derive(Clone)]
enum Start {
    Snapshot(&'static [u8]),
    Source(Arc<String>),
}

fn load(start: &Start, link: Link, limits: Limits) -> Result<(JsRuntime, Guard), Box<dyn Error>> {
    let mut runtime = JsRuntime::try_new(RuntimeOptions {
        extensions: vec![days_host::init(link)],
        startup_snapshot: match start {
            Start::Snapshot(snapshot) => Some(snapshot),
            Start::Source(_) => None,
        },
        create_params: limits.create_params(),
        ..Default::default()
    })?;
    let guard = Guard::new(&mut runtime, limits);
    if let Start::Source(bundle) = start {
        let evaluated = guard.run(|| -> Result<(), Box<dyn Error>> {
            runtime.execute_script("<days:prelude>", include_str!("prelude.js"))?;
            runtime.execute_script("<days:bundle>", bundle.to_string())?;
            runtime.execute_script("<days:timers>", "delete globalThis.__daysLiveTimers")?;
            Ok(())
        });
        if let Err(error) = evaluated {
            return Err(guard.exceeded().map_or(error, |reason| format!("The actor bundle stopped: {reason}").into()));
        }
    }
    Ok((runtime, guard))
}

/// `days --snapshot <bundle> <out>`: evaluates the bundle and writes a V8 snapshot of the result to `out`.
fn write_snapshot(bundle: &str, out: &str) -> Result<(), Box<dyn Error>> {
    let (output, _closed) = mpsc::unbounded_channel();
    let link = Link { output, requests: Arc::new(Requests::default()) };
    let mut runtime = JsRuntimeForSnapshot::try_new(RuntimeOptions {
        extensions: vec![days_host::init(link)],
        ..Default::default()
    })?;
    runtime.execute_script("<days:prelude>", include_str!("prelude.js"))?;
    runtime.execute_script("<days:bundle>", std::fs::read_to_string(bundle)?)?;
    let timers = runtime.execute_script("<days:timers>", "const n = globalThis.__daysLiveTimers(); delete globalThis.__daysLiveTimers; n")?;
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
    Ok(Start::Source(Arc::new(std::fs::read_to_string(bundle)?)))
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

async fn run_actor(start: Start, link: Link, limits: Limits, loading: Arc<Mutex<()>>, mut commands: mpsc::UnboundedReceiver<Command>) {
    let output = link.output.clone();
    // One isolate loads at a time, in the order they were started, so the one needed first is not slowed
    // down by the ones loading for later.
    let mut loaded = {
        let _turn = loading.lock().expect("loading lock");
        load(&start, link, limits).map_err(|error| error.to_string())
    };
    loop {
        let line = match &mut loaded {
            // Timers the actor left running keep firing between invocations.
            Ok((runtime, guard)) => tokio::select! {
                biased;
                line = commands.recv() => line,
                result = guard.timed(runtime.run_event_loop(PollEventLoopOptions::default())) => {
                    if guard.exceeded().is_some() {
                        break;
                    }
                    if let Err(error) = result {
                        eprintln!("days: actor event loop failed: {error}");
                    }
                    commands.recv().await
                }
            },
            Err(_) => commands.recv().await,
        };
        let line = match line {
            None => break,
            Some(Command::Assign(actor)) => {
                if let Ok((runtime, _)) = &mut loaded {
                    runtime.op_state().borrow_mut().put(Hosted(actor));
                }
                continue;
            }
            Some(Command::Line(line)) => line,
        };
        let reply = match &mut loaded {
            Ok((runtime, guard)) => {
                let reply = guard.timed(handle(runtime, &line)).await;
                match guard.exceeded() {
                    Some(reason) => {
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
    // Went over its limits. The dispatcher sends the actor's next line to a fresh isolate once this closes; lines
    // already sent here get told the isolate is gone, so the runtime starts the actor again from its last commit.
    commands.close();
    while let Some(command) = commands.recv().await {
        if let Command::Line(line) = command {
            let reason = loaded.as_ref().ok().and_then(|(_, guard)| guard.exceeded()).unwrap_or_default();
            let _ = output.send(lost(&line, &reason, false));
        }
    }
}

/// Starts an isolate on its own thread. It loads the bundle at once and waits for `Command::Assign`.
fn spawn_isolate(start: Start, link: Link, limits: Limits, loading: Arc<Mutex<()>>) -> Result<mpsc::UnboundedSender<Command>, Box<dyn Error>> {
    let (sender, receiver) = mpsc::unbounded_channel();
    std::thread::Builder::new().name("days-isolate".to_owned()).spawn(move || {
        match tokio::runtime::Builder::new_current_thread().enable_all().build() {
            Ok(runtime) => runtime.block_on(run_actor(start, link, limits, loading, receiver)),
            Err(error) => eprintln!("days: could not start an actor thread: {error}"),
        }
    })?;
    Ok(sender)
}

/// Isolates loading or loaded ahead of use. Taking one starts its replacement.
struct Pool {
    start: Start,
    link: Link,
    limits: Limits,
    loading: Arc<Mutex<()>>,
    idle: VecDeque<mpsc::UnboundedSender<Command>>,
}

impl Pool {
    fn new(start: Start, link: Link, limits: Limits) -> Result<Self, Box<dyn Error>> {
        let mut pool = Pool { start, link, limits, loading: Arc::new(Mutex::new(())), idle: VecDeque::new() };
        pool.fill()?;
        Ok(pool)
    }

    fn fill(&mut self) -> Result<(), Box<dyn Error>> {
        while self.idle.len() < POOL_SIZE {
            self.idle.push_back(spawn_isolate(self.start.clone(), self.link.clone(), self.limits, self.loading.clone())?);
        }
        Ok(())
    }

    fn take(&mut self, actor: String) -> Result<mpsc::UnboundedSender<Command>, Box<dyn Error>> {
        let sender = match self.idle.pop_front() {
            Some(sender) => sender,
            None => spawn_isolate(self.start.clone(), self.link.clone(), self.limits, self.loading.clone())?,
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
    actors: HashMap<String, mpsc::UnboundedSender<Command>>,
    requests: Arc<Requests>,
    output: Output,
}

impl Actors {
    fn start(bundle: &str, output: Output) -> Result<Self, Box<dyn Error>> {
        Self::from(start_for(bundle)?, output, Limits::NONE)
    }

    /// Actor isolates that evaluate `bundle` instead of starting from its snapshot, each held to `limits`.
    fn evaluating(bundle: &str, output: Output, limits: Limits) -> Result<Self, Box<dyn Error>> {
        Self::from(Start::Source(Arc::new(std::fs::read_to_string(bundle)?)), output, limits)
    }

    fn from(start: Start, output: Output, limits: Limits) -> Result<Self, Box<dyn Error>> {
        let requests = Arc::new(Requests::default());
        let pool = Pool::new(start, Link { output: output.clone(), requests: requests.clone() }, limits)?;
        Ok(Actors { pool, actors: HashMap::new(), requests, output })
    }

    /// Takes an invoke, reply or forget line.
    fn line(&mut self, line: String) -> Result<(), Box<dyn Error>> {
        let envelope: Value = serde_json::from_str(&line)?;
        match envelope.get("t").and_then(Value::as_str) {
            Some("invoke") => {
                let actor = envelope.get("actor").and_then(Value::as_str).ok_or("invoke without an actor")?.to_owned();
                // An isolate that went over its limits closes; the actor's next line goes to a fresh one.
                let mut command = Command::Line(line);
                if let Some(sender) = self.actors.get(&actor).filter(|sender| !sender.is_closed()) {
                    match sender.send(command) {
                        Ok(()) => return Ok(()),
                        Err(mpsc::error::SendError(unsent)) => command = unsent,
                    }
                }
                let sender = self.pool.take(actor.clone())?;
                self.actors.insert(actor, sender.clone());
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
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let bundle = match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["--bundle", path] => path.to_owned(),
        ["--snapshot", bundle, out] => return write_snapshot(bundle, out),
        ["--apps", ref options @ ..] => return app::run(app::Options::parse(options)?).await,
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

    let mut actors = Actors::start(&bundle, output)?;
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        actors.line(line)?;
    }
    Ok(())
}

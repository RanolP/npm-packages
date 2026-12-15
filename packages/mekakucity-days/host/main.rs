//! The days host runs each actor instance in its own V8 isolate on its own thread. It holds no actor rules:
//! the test process owns state, versions, mailboxes and transactions, and talks to the host over one JSON
//! object per line on stdin and stdout.
//!
//! - `{"t":"invoke","id":N,"actor":ID,...}` goes to that actor's isolate, which answers `{"t":"done","id":N,...}`.
//! - An isolate's `op_days_request` writes `{"t":"req","id":R,"actor":ID,"body":...}`; the test process answers
//!   `{"t":"reply","id":R,...}`.
//! - `{"t":"reset","id":N}` drops every isolate and answers `{"t":"done","id":N,"ok":true}`.

use deno_core::{JsRuntime, OpState, PollEventLoopOptions, RuntimeOptions, op2, v8};
use deno_error::JsErrorBox;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::collections::HashMap;
use std::error::Error;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

type Output = mpsc::UnboundedSender<String>;

#[derive(Default)]
struct Requests {
    next: AtomicU64,
    pending: Mutex<HashMap<u64, oneshot::Sender<String>>>,
}

#[derive(Clone)]
struct Link {
    actor: String,
    output: Output,
    requests: Arc<Requests>,
}

/// Sends `body` (a JSON value) to the test process and resolves with its whole reply line.
#[op2]
#[string]
async fn op_days_request(state: Rc<RefCell<OpState>>, #[string] body: String) -> Result<String, JsErrorBox> {
    let link = state.borrow().borrow::<Link>().clone();
    let id = link.requests.next.fetch_add(1, Ordering::Relaxed);
    let (sender, receiver) = oneshot::channel();
    link.requests.pending.lock().expect("request table").insert(id, sender);
    let actor = serde_json::to_string(&link.actor).map_err(JsErrorBox::from_err)?;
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
    },
);

fn load(bundle: &str, link: Link) -> Result<JsRuntime, Box<dyn Error>> {
    let mut runtime = JsRuntime::new(RuntimeOptions {
        extensions: vec![days_host::init(link)],
        ..Default::default()
    });
    runtime.execute_script("<days:prelude>", include_str!("prelude.js"))?;
    runtime.execute_script("<days:bundle>", bundle.to_owned())?;
    Ok(runtime)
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

async fn run_actor(bundle: Arc<String>, link: Link, mut commands: mpsc::UnboundedReceiver<String>) {
    let output = link.output.clone();
    let mut loaded = load(&bundle, link).map_err(|error| error.to_string());
    loop {
        let line = match &mut loaded {
            // Timers the actor left running keep firing between invocations.
            Ok(runtime) => tokio::select! {
                biased;
                line = commands.recv() => line,
                result = runtime.run_event_loop(PollEventLoopOptions::default()) => {
                    if let Err(error) = result {
                        eprintln!("days: actor event loop failed: {error}");
                    }
                    commands.recv().await
                }
            },
            Err(_) => commands.recv().await,
        };
        let Some(line) = line else { break };
        let reply = match &mut loaded {
            Ok(runtime) => handle(runtime, &line).await.unwrap_or_else(|error| failure(&line, &error.to_string())),
            Err(error) => failure(&line, &format!("Could not load the actor bundle: {error}")),
        };
        if output.send(reply).is_err() {
            break;
        }
    }
}

fn spawn_actor(bundle: Arc<String>, link: Link) -> Result<mpsc::UnboundedSender<String>, Box<dyn Error>> {
    let (sender, receiver) = mpsc::unbounded_channel();
    std::thread::Builder::new().name(format!("days-actor-{}", link.actor)).spawn(move || {
        match tokio::runtime::Builder::new_current_thread().enable_all().build() {
            Ok(runtime) => runtime.block_on(run_actor(bundle, link, receiver)),
            Err(error) => eprintln!("days: could not start an actor thread: {error}"),
        }
    })?;
    Ok(sender)
}

fn bundle_path() -> Result<String, Box<dyn Error>> {
    let mut args = std::env::args().skip(1);
    match (args.next().as_deref(), args.next(), args.next()) {
        (Some("--bundle"), Some(path), None) => Ok(path),
        _ => Err("usage: days --bundle <file>".into()),
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn Error>> {
    let bundle = Arc::new(std::fs::read_to_string(bundle_path()?)?);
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

    let requests = Arc::new(Requests::default());
    let mut actors: HashMap<String, mpsc::UnboundedSender<String>> = HashMap::new();
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        let envelope: Value = serde_json::from_str(&line)?;
        match envelope.get("t").and_then(Value::as_str) {
            Some("invoke") => {
                let actor = envelope.get("actor").and_then(Value::as_str).ok_or("invoke without an actor")?.to_owned();
                let sender = match actors.get(&actor) {
                    Some(sender) => sender.clone(),
                    None => {
                        let link = Link { actor: actor.clone(), output: output.clone(), requests: requests.clone() };
                        let sender = spawn_actor(bundle.clone(), link)?;
                        actors.insert(actor, sender.clone());
                        sender
                    }
                };
                sender.send(line).map_err(|_| "actor thread stopped")?;
            }
            Some("reply") => {
                let id = envelope.get("id").and_then(Value::as_u64).ok_or("reply without an id")?;
                if let Some(sender) = requests.pending.lock().expect("request table").remove(&id) {
                    let _ = sender.send(line);
                }
            }
            Some("reset") => {
                actors.clear();
                output.send(json!({ "t": "done", "id": envelope.get("id"), "ok": true }).to_string())?;
            }
            _ => return Err(format!("unknown message: {line}").into()),
        }
    }
    Ok(())
}

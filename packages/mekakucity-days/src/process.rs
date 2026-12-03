//! child_process as journaled external ops. One process is one external op: an intent (fsynced before the fork), the
//! process group id (fsynced right after, so a crash can find the orphan), then completion events -- proc_chunk
//! (a blob per read) and proc_exit -- each fsynced before JS sees it. Replay hands recorded events back without
//! forking; an intent whose proc_exit never made it fails "interrupted non-idempotent op spawn at seq N".
use crate::external::External;
use crate::intent::IntentDb;
use crate::invocation::{Ctx, Done, OUTSIDE_ACTION, with_ctx};
use crate::journal::{Entry, Step, hash_parts};
use crate::node::ported::sys::NodeEnv;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use deno_core::{OpState, extension, op2};
use deno_error::JsErrorBox;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::os::unix::process::ExitStatusExt;
use std::path::PathBuf;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;

pub(crate) enum Control {
    Input(Vec<u8>),
    CloseInput,
    Signal(i32),
}

pub(crate) enum ProcState {
    /// The journal holds this process's events; nothing runs.
    Recorded,
    Running { pgid: i32, control: mpsc::UnboundedSender<Control> },
}

pub(crate) struct ProcDone {
    id: u64,
    event: ProcEvent,
}

enum ProcEvent {
    Chunk { fd: u8, data: Vec<u8> },
    Exit { code: Option<i32>, signal: Option<i32> },
    Failed(String),
}

pub(crate) struct SpawnRequest {
    /// As the app wrote it; the intent hashes this, never a host path.
    file: String,
    args: Vec<String>,
    /// `args` with /scratch paths mapped to the host scratch dir; what the child is started with.
    host_args: Vec<String>,
    /// The actor-fs cwd the app sees.
    cwd: String,
    env: BTreeMap<String, String>,
    resolved: PathBuf,
    cwd_host: PathBuf,
}

impl SpawnRequest {
    fn hash(&self) -> String {
        let env: Vec<String> = self.env.iter().map(|(key, value)| format!("{key}={value}")).collect();
        let env_hash = hash_parts(&env.iter().map(|line| line.as_bytes()).collect::<Vec<_>>());
        let mut parts: Vec<&[u8]> = vec![self.file.as_bytes(), self.cwd.as_bytes(), env_hash.as_bytes()];
        parts.extend(self.args.iter().map(|arg| arg.as_bytes()));
        hash_parts(&parts)
    }
}

/// Identifies the machine boot this host runs in; a recorded pgid from another boot belongs to someone else now.
fn boot_id() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let name = std::ffi::CString::new("kern.bootsessionuuid").ok()?;
        let mut buffer = [0u8; 64];
        let mut size = buffer.len();
        let status = unsafe { libc::sysctlbyname(name.as_ptr(), buffer.as_mut_ptr().cast(), &mut size, std::ptr::null_mut(), 0) };
        if status != 0 {
            return None;
        }
        Some(String::from_utf8_lossy(&buffer[..size]).trim_end_matches('\0').to_owned())
    }
    #[cfg(target_os = "linux")]
    {
        std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok().map(|text| text.trim().to_owned())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        None
    }
}

/// When process `pid` started, as an opaque string equal across calls for the same process and different for a pid
/// that was reused. None when the process is gone.
fn process_start(pid: i32) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let written = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&mut info as *mut libc::proc_bsdinfo).cast(), size) };
        (written == size).then(|| format!("{}.{:06}", info.pbi_start_tvsec, info.pbi_start_tvusec))
    }
    #[cfg(target_os = "linux")]
    {
        // Field 22 of /proc/<pid>/stat (clock ticks since boot); the command name may hold spaces, so count after ')'.
        let text = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        text.rsplit_once(')')?.1.split_whitespace().nth(19).map(str::to_owned)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = pid;
        None
    }
}

/// The spawn_pgid record: the group id plus what proves, after a restart or a reboot, that it is still our child.
fn pgid_record(pgid: i32) -> String {
    json!({ "pgid": pgid, "boot": boot_id(), "start": process_start(pgid) }).to_string()
}

/// The recorded group, only when this boot and the leader's start time both still match.
fn verified_pgid(record: &str) -> Result<i32, String> {
    let value: Value = serde_json::from_str(record).map_err(|_| "legacy record without boot id and start time".to_owned())?;
    let pgid = value["pgid"].as_i64().ok_or("record has no pgid")? as i32;
    if value["boot"].as_str().is_none() || value["boot"].as_str() != boot_id().as_deref() {
        return Err("recorded under another boot".to_owned());
    }
    match (value["start"].as_str(), process_start(pgid)) {
        (Some(recorded), Some(now)) if recorded == now => Ok(pgid),
        _ => Err("group leader is gone or is a different process".to_owned()),
    }
}

/// SIGKILLs a process group a dead host left behind; true when something was there to kill.
pub(crate) fn kill_group(pgid: i32) -> bool {
    pgid > 1 && unsafe { libc::killpg(pgid, libc::SIGKILL) } == 0
}

/// Startup: before an interrupted invocation is resumed (and so failed), SIGKILL every process group its journal
/// started and never saw exit.
pub(crate) fn kill_orphans(db: &IntentDb, invocation_id: &str) {
    let Ok(entries) = db.load_journal(invocation_id) else { return };
    for entry in entries.iter().filter(|entry| entry.op == "spawn_pgid") {
        let finished = entries
            .iter()
            .any(|other| (other.op == "proc_exit" || other.op == "spawn_sync_result") && other.args_hash == entry.args_hash);
        let Some(record) = entry.result.as_deref() else { continue };
        if finished {
            continue;
        }
        match verified_pgid(record) {
            Ok(pgid) if kill_group(pgid) => {
                eprintln!("katsudou: killed orphan process group {pgid} of invocation {invocation_id} (spawn at seq {})", entry.args_hash);
            }
            Ok(_) => {}
            // Not provably ours: leave it alone rather than SIGKILL an unrelated group.
            Err(why) => eprintln!(
                "katsudou: lost process group {record} of invocation {invocation_id} (spawn at seq {}): {why}; not killed",
                entry.args_hash
            ),
        }
    }
}

fn exit_signal(status: &std::process::ExitStatus) -> (Option<i32>, Option<i32>) {
    (status.code(), status.signal())
}

async fn run_child(
    id: u64,
    mut child: tokio::process::Child,
    pgid: i32,
    mut control: mpsc::UnboundedReceiver<Control>,
    sender: mpsc::UnboundedSender<Done>,
) {
    let mut stdin = child.stdin.take();
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    let mut out_buf = vec![0u8; 65536];
    let mut err_buf = vec![0u8; 65536];
    let send = |event| {
        let _ = sender.send(Done::Proc(ProcDone { id, event }));
    };
    loop {
        if stdout.is_none() && stderr.is_none() {
            break;
        }
        tokio::select! {
            read = async { stdout.as_mut().unwrap().read(&mut out_buf).await }, if stdout.is_some() => match read {
                Ok(0) | Err(_) => stdout = None,
                Ok(n) => send(ProcEvent::Chunk { fd: 1, data: out_buf[..n].to_vec() }),
            },
            read = async { stderr.as_mut().unwrap().read(&mut err_buf).await }, if stderr.is_some() => match read {
                Ok(0) | Err(_) => stderr = None,
                Ok(n) => send(ProcEvent::Chunk { fd: 2, data: err_buf[..n].to_vec() }),
            },
            message = control.recv() => match message {
                Some(Control::Input(data)) => {
                    if let Some(pipe) = stdin.as_mut() {
                        if pipe.write_all(&data).await.is_err() {
                            stdin = None;
                        }
                    }
                }
                Some(Control::CloseInput) => stdin = None,
                Some(Control::Signal(signal)) => unsafe {
                    libc::killpg(pgid, signal);
                },
                None => {}
            },
        }
    }
    drop(stdin);
    match child.wait().await {
        Ok(status) => {
            let (code, signal) = exit_signal(&status);
            send(ProcEvent::Exit { code, signal });
        }
        Err(error) => send(ProcEvent::Failed(error.to_string())),
    }
}

impl Ctx {
    fn proc_spawn(&mut self, request: SpawnRequest) -> Result<u64, String> {
        let hash = request.hash();
        match self.journal.begin("spawn", &hash)? {
            Step::Replayed(entry) => {
                let id = entry.seq;
                let key = id.to_string();
                if self.journal.peek().is_some_and(|next| next.op == "spawn_pgid" && next.args_hash == key) {
                    self.journal.begin("spawn_pgid", &key)?;
                }
                if self.journal.recorded("proc_exit", &key).is_none() {
                    return Err(format!("interrupted non-idempotent op spawn at seq {id}"));
                }
                self.procs.insert(id, ProcState::Recorded);
                Ok(id)
            }
            Step::Live => {
                let intent = json!({ "file": request.file, "args": request.args, "cwd": request.cwd }).to_string();
                let id = self.journal.append("spawn", hash, Some(intent), Vec::new());
                self.flush(true)?;
                let mut command = tokio::process::Command::new(&request.resolved);
                command
                    .args(&request.host_args)
                    .env_clear()
                    .envs(&request.env)
                    .current_dir(&request.cwd_host)
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .process_group(0)
                    .kill_on_drop(true);
                let (control_tx, control_rx) = mpsc::unbounded_channel();
                match command.spawn() {
                    Ok(child) => {
                        let pgid = child.id().map(|pid| pid as i32).unwrap_or(0);
                        self.journal.append("spawn_pgid", id.to_string(), Some(pgid_record(pgid)), Vec::new());
                        if let Err(error) = self.flush(true) {
                            kill_group(pgid);
                            return Err(error);
                        }
                        self.procs.insert(id, ProcState::Running { pgid, control: control_tx });
                        let sender = self.sender.clone();
                        self.tasks.push(tokio::spawn(run_child(id, child, pgid, control_rx, sender)));
                    }
                    Err(error) => {
                        self.procs.insert(id, ProcState::Running { pgid: 0, control: control_tx });
                        let _ = self.sender.send(Done::Proc(ProcDone { id, event: ProcEvent::Failed(error.to_string()) }));
                    }
                }
                Ok(id)
            }
        }
    }

    fn proc_control(&mut self, op: &str, id: u64, data: Vec<u8>, flag: i32, message: impl FnOnce() -> Control) -> Result<(), String> {
        let hash = hash_parts(&[id.to_string().as_bytes(), &data, &flag.to_le_bytes()]);
        if let Step::Live = self.journal.begin(op, &hash)? {
            self.journal.append(op, hash, None, data);
            if let Some(ProcState::Running { control, .. }) = self.procs.get(&id) {
                let _ = control.send(message());
            }
        }
        Ok(())
    }

    /// A process event the journal recorded, handed to JS in recorded order.
    pub(crate) fn replay_proc(&mut self, head: Entry) -> Result<Value, String> {
        let id: u64 = head.args_hash.parse().map_err(|_| format!("bad {} entry", head.op))?;
        if !self.procs.contains_key(&id) {
            return Err(format!("nondeterminism at seq {}: expected {}, got no spawned process {id}", head.seq, head.op));
        }
        self.journal.begin(&head.op, &head.args_hash)?;
        let meta: Value = head.result.as_deref().and_then(|text| serde_json::from_str(text).ok()).unwrap_or(Value::Null);
        if head.op == "proc_exit" {
            self.procs.remove(&id);
        }
        Ok(proc_event(&head.op, id, &meta, &head.blob))
    }

    pub(crate) fn live_proc_done(&mut self, done: ProcDone) -> Result<Value, String> {
        let id = done.id;
        let (op, meta, blob) = match done.event {
            ProcEvent::Chunk { fd, data } => ("proc_chunk", json!({ "fd": fd }), data),
            ProcEvent::Exit { code, signal } => ("proc_exit", json!({ "code": code, "signal": signal }), Vec::new()),
            ProcEvent::Failed(error) => ("proc_exit", json!({ "error": error }), Vec::new()),
        };
        self.journal.append(op, id.to_string(), Some(meta.to_string()), blob.clone());
        // The result is durable before JS can see it.
        self.flush(true)?;
        if op == "proc_exit" {
            self.procs.remove(&id);
        }
        Ok(proc_event(op, id, &meta, &blob))
    }

    pub(crate) fn procs_running(&self) -> bool {
        self.procs.values().any(|state| matches!(state, ProcState::Running { .. }))
    }

    pub(crate) fn kill_running(&mut self) {
        for state in self.procs.values() {
            if let ProcState::Running { pgid, .. } = state {
                kill_group(*pgid);
            }
        }
    }

    fn proc_sync(&mut self, request: SpawnRequest, input: Vec<u8>) -> Result<Value, String> {
        let hash = hash_parts(&[request.hash().as_bytes(), &input]);
        match self.journal.begin("spawn_sync", &hash)? {
            Step::Replayed(entry) => {
                let key = entry.seq.to_string();
                if self.journal.peek().is_some_and(|next| next.op == "spawn_pgid" && next.args_hash == key) {
                    self.journal.begin("spawn_pgid", &key)?;
                }
                match self.journal.begin("spawn_sync_result", &key) {
                    Ok(Step::Replayed(result)) => Ok(sync_value(&result)),
                    _ => Err(format!("interrupted non-idempotent op spawn_sync at seq {}", entry.seq)),
                }
            }
            Step::Live => {
                let id = self.journal.append("spawn_sync", hash, Some(json!({ "file": request.file, "args": request.args }).to_string()), Vec::new());
                self.flush(true)?;
                let key = id.to_string();
                let mut command = std::process::Command::new(&request.resolved);
                command
                    .args(&request.host_args)
                    .env_clear()
                    .envs(&request.env)
                    .current_dir(&request.cwd_host)
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped());
                std::os::unix::process::CommandExt::process_group(&mut command, 0);
                let (meta, blob) = match command.spawn() {
                    Err(error) => (json!({ "error": error.to_string() }), Vec::new()),
                    Ok(mut child) => {
                        self.journal.append("spawn_pgid", key.clone(), Some(pgid_record(child.id() as i32)), Vec::new());
                        self.flush(true)?;
                        let stdin = child.stdin.take();
                        let writer = std::thread::spawn(move || {
                            if let Some(mut pipe) = stdin {
                                let _ = std::io::Write::write_all(&mut pipe, &input);
                            }
                        });
                        let output = child.wait_with_output();
                        let _ = writer.join();
                        match output {
                            Ok(output) => {
                                let (code, signal) = exit_signal(&output.status);
                                let mut blob = output.stdout.clone();
                                blob.extend_from_slice(&output.stderr);
                                (json!({ "code": code, "signal": signal, "stdout": output.stdout.len() }), blob)
                            }
                            Err(error) => (json!({ "error": error.to_string() }), Vec::new()),
                        }
                    }
                };
                self.journal.append("spawn_sync_result", key, Some(meta.to_string()), blob.clone());
                self.flush(true)?;
                let entry = Entry { seq: 0, op: "spawn_sync_result".to_owned(), args_hash: String::new(), result: Some(meta.to_string()), blob };
                Ok(sync_value(&entry))
            }
        }
    }
}

fn sync_value(entry: &Entry) -> Value {
    let meta: Value = entry.result.as_deref().and_then(|text| serde_json::from_str(text).ok()).unwrap_or(Value::Null);
    let split = meta["stdout"].as_u64().unwrap_or(0) as usize;
    let split = split.min(entry.blob.len());
    json!({
        "code": meta["code"], "signal": meta["signal"], "error": meta["error"],
        "stdout": STANDARD.encode(&entry.blob[..split]),
        "stderr": STANDARD.encode(&entry.blob[split..]),
    })
}

fn proc_event(op: &str, id: u64, meta: &Value, blob: &[u8]) -> Value {
    if op == "proc_chunk" {
        json!({ "t": "proc", "id": id, "k": "chunk", "fd": meta["fd"], "b64": STANDARD.encode(blob) })
    } else {
        json!({ "t": "proc", "id": id, "k": "exit", "code": meta["code"], "signal": meta["signal"], "error": meta["error"] })
    }
}

fn request(state: &OpState, file: String, args: Vec<String>, cwd: String, env: BTreeMap<String, String>) -> Result<SpawnRequest, JsErrorBox> {
    let external = state.borrow::<External>();
    let resolved = external.resolve_command(&file).map_err(JsErrorBox::generic)?;
    let cwd_host = crate::node::scratch::host_path(state, &cwd)
        .ok_or_else(|| JsErrorBox::generic(format!("child_process: cwd {cwd} must be inside /scratch")))?;
    std::fs::create_dir_all(&cwd_host).map_err(|error| JsErrorBox::generic(format!("child_process: cwd {cwd}: {error}")))?;
    let env = external.child_env(&state.borrow::<NodeEnv>().0, env);
    // The app addresses scratch as /scratch/...; the child is a host process, so those arguments name the host dir.
    // The intent still hashes the app's own arguments (SpawnRequest::hash), so replay never sees a host path.
    let host_args: Vec<String> = args
        .iter()
        .map(|arg| {
            if arg == "/scratch" || arg.starts_with("/scratch/") {
                crate::node::scratch::host_path(state, arg).map(|path| path.to_string_lossy().into_owned()).unwrap_or_else(|| arg.clone())
            } else {
                arg.clone()
            }
        })
        .collect();
    Ok(SpawnRequest { file, args, host_args, cwd, env, resolved, cwd_host })
}

#[op2]
fn op_k_proc_spawn(
    state: &mut OpState,
    #[string] file: String,
    #[serde] args: Vec<String>,
    #[string] cwd: String,
    #[serde] env: BTreeMap<String, String>,
) -> Result<f64, JsErrorBox> {
    let spawn = request(state, file, args, cwd, env)?;
    with_ctx(state, || Err(OUTSIDE_ACTION.to_owned()), |ctx| ctx.proc_spawn(spawn)).map(|id| id as f64)
}

#[op2]
#[serde]
fn op_k_proc_sync(
    state: &mut OpState,
    #[string] file: String,
    #[serde] args: Vec<String>,
    #[string] cwd: String,
    #[serde] env: BTreeMap<String, String>,
    #[buffer] input: &[u8],
) -> Result<serde_json::Value, JsErrorBox> {
    let spawn = request(state, file, args, cwd, env)?;
    let input = input.to_vec();
    with_ctx(state, || Err(OUTSIDE_ACTION.to_owned()), |ctx| ctx.proc_sync(spawn, input))
}

#[op2(fast)]
fn op_k_proc_input(state: &mut OpState, id: f64, #[buffer] data: &[u8], close: bool) -> Result<(), JsErrorBox> {
    let bytes = data.to_vec();
    let payload = bytes.clone();
    with_ctx(state, || Err(OUTSIDE_ACTION.to_owned()), |ctx| {
        ctx.proc_control("proc_input", id as u64, bytes, close as i32, move || if close { Control::CloseInput } else { Control::Input(payload) })
    })
}

#[op2(fast)]
fn op_k_proc_kill(state: &mut OpState, id: f64, signal: i32) -> Result<(), JsErrorBox> {
    with_ctx(state, || Err(OUTSIDE_ACTION.to_owned()), |ctx| {
        ctx.proc_control("proc_kill", id as u64, Vec::new(), signal, move || Control::Signal(signal))
    })
}

extension!(katsudou_process, ops = [op_k_proc_spawn, op_k_proc_sync, op_k_proc_input, op_k_proc_kill]);

pub(crate) fn extension() -> deno_core::Extension {
    katsudou_process::init()
}

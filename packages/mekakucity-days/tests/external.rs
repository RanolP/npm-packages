//! End-to-end checks: addons and child processes are journaled external ops.
//! Run with `pnpm run e2e`; each check prints expected vs actual.
mod common;

use common::{Server, check, request_with};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant};

const EXTERNAL: &str = "/apps/demo/_actors/External";

fn bundle() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/external/dist/external.js")
}

fn wait_until(what: &str, seconds: u64, mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(seconds);
    while !condition() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        thread::sleep(Duration::from_millis(25));
    }
}

/// One test's sandbox: data dir, a --path-allow dir holding wrapper scripts, and a spawn log.
struct Sandbox {
    data: PathBuf,
    bin: PathBuf,
    log: PathBuf,
}

impl Sandbox {
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!("katsudou-external-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (bin, data, log) = (root.join("bin"), root.join("data"), root.join("spawns.log"));
        std::fs::create_dir_all(&bin).unwrap();
        let real = String::from_utf8(Command::new("sh").args(["-c", "command -v ffmpeg"]).output().unwrap().stdout).unwrap();
        let real = real.trim();
        assert!(!real.is_empty(), "ffmpeg is not on PATH");
        // exec keeps the pid, so the logged pid is the ffmpeg process itself.
        write_script(&bin.join("ffmpeg"), &format!("#!/bin/sh\necho \"$$ $*\" >> {}\nexec {real} \"$@\"\n", log.display()));
        write_script(&bin.join("ln"), "#!/bin/sh\nexec /bin/ln \"$@\"\n");
        write_script(&bin.join("sh"), "#!/bin/sh\nexec /bin/sh \"$@\"\n");
        write_script(&bin.join("head"), "#!/bin/sh\nexec /usr/bin/head \"$@\"\n");
        write_script(&bin.join("showenv"), "#!/bin/sh\nexec /usr/bin/env\n");
        Self { data, bin, log }
    }

    fn spawn(&self) -> Server {
        let platform = if cfg!(target_os = "macos") { "darwin" } else { "linux" };
        let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
        let modules = format!("demo={}/node_modules", env!("CARGO_MANIFEST_DIR"));
        let platform = format!("demo=npm_config_platform={platform}");
        let arch = format!("demo=npm_config_arch={arch}");
        let bin = self.bin.display().to_string();
        let extra = ["--modules", &modules, "--path-allow", &bin, "--env", &platform, "--env", &arch];
        Server::spawn_bundle(&self.data, &extra, &bundle())
    }

    /// Pids of the ffmpeg processes the wrapper started, in spawn order.
    fn spawns(&self) -> Vec<String> {
        std::fs::read_to_string(&self.log)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| line.split_whitespace().next().map(str::to_owned))
            .collect()
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        if let Some(root) = self.data.parent() {
            let _ = std::fs::remove_dir_all(root);
        }
    }
}

fn write_script(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::write(path, body).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

fn alive(pid: &str) -> bool {
    Command::new("kill").args(["-0", pid]).output().map(|out| out.status.success()).unwrap_or(false)
}

/// Fires an action the test will outlive; the connection dies with the server.
fn start_action(server: &Server, id: &str, action: &str, body: &str, key: &str) {
    let (address, path, body, key) = (server.address, format!("{EXTERNAL}/{id}/{action}"), body.to_owned(), key.to_owned());
    thread::spawn(move || {
        let _ = request_with(address, "POST", &path, &body, &[("Idempotency-Key", &key)]);
    });
}

fn invocation(server: &Server, key: &str) -> Value {
    let mut found = Value::Null;
    wait_until("the invocation row", 10, || {
        let response = server.get(&format!("/_katsudou/invocations?idempotencyKey={key}"));
        if response.status == 200 {
            found = serde_json::from_str(&response.body).unwrap();
        }
        response.status == 200
    });
    found
}

fn finished(server: &Server, key: &str) -> Value {
    let mut last = Value::Null;
    wait_until("the invocation to leave pending", 60, || {
        last = invocation(server, key);
        last["status"] != "pending"
    });
    last
}

fn call(server: &Server, id: &str, action: &str, body: &str) -> (u16, String) {
    let response = server.post_with(&format!("{EXTERNAL}/{id}/{action}"), body, &[]);
    (response.status, response.body)
}

fn native_runs(server: &Server) -> u64 {
    let stats: Value = serde_json::from_str(&server.get("/_debug/stats").body).unwrap();
    stats["nativeRuns"].as_u64().expect("nativeRuns in /_debug/stats")
}

/// Waits until the native calls of a running action stop growing, i.e. it is inside its timer.
fn wait_for_native_calls(server: &Server) -> u64 {
    wait_until("native calls to start", 30, || native_runs(server) > 0);
    let mut last = 0;
    wait_until("native calls to settle", 30, || {
        let now = native_runs(server);
        let settled = now == last;
        last = now;
        thread::sleep(Duration::from_millis(150));
        settled
    });
    last
}

fn sha_of(body: &str) -> String {
    let value: Value = serde_json::from_str(body).unwrap();
    value["sha256"].as_str().unwrap().to_owned()
}

#[test]
fn a_ffmpeg_output_in_scratch_survives_kill_in_the_overlay() {
    let sandbox = Sandbox::new("a");
    let mut server = sandbox.spawn();
    let (status, body) = call(&server, "a1", "transcode", "[]");
    check("a) transcode status", "200", &status.to_string());
    let first = sha_of(&body);
    check("a) ffmpeg spawned for each of the two commands", "2", &sandbox.spawns().len().to_string());
    server.kill();

    let server = sandbox.spawn();
    let (status, body) = call(&server, "a1", "overlayHash", "[]");
    check("a) overlay status after kill -9", "200", &status.to_string());
    check("a) overlay sha256 equals the first run", &first, &sha_of(&body));
    check("a) restart spawned no ffmpeg", "2", &sandbox.spawns().len().to_string());
}

#[test]
fn b_kill_during_ffmpeg_fails_the_op_and_leaves_no_orphan() {
    let sandbox = Sandbox::new("b");
    let mut server = sandbox.spawn();
    start_action(&server, "b1", "long", "[30]", "k-b");
    wait_until("ffmpeg to be spawned", 20, || sandbox.spawns().len() == 1);
    let pid = sandbox.spawns().remove(0);
    check("b) ffmpeg alive before the kill", "true", &alive(&pid).to_string());
    server.kill();

    let server = sandbox.spawn();
    let done = finished(&server, "k-b");
    check("b) status", "failed", done["status"].as_str().unwrap());
    let reason = done["failureReason"].as_str().unwrap();
    check("b) failure reason", "true", &reason.contains("interrupted non-idempotent op").to_string());
    check("b) ffmpeg spawned exactly once", "1", &sandbox.spawns().len().to_string());
    wait_until("the orphan to die", 5, || !alive(&pid));
    check("b) killed run's ffmpeg is gone after restart", "false", &alive(&pid).to_string());

    let id = done["id"].as_str().unwrap();
    let retried = server.post_with(&format!("/_katsudou/invocations/{id}/retry"), "", &[]);
    check("b) retry status", "200", &retried.status.to_string());
    check("b) retry body", "\"done\"", &retried.body);
    check("b) retry spawned a second ffmpeg", "2", &sandbox.spawns().len().to_string());
}

#[test]
fn c_completed_process_is_not_rerun_on_replay() {
    let sandbox = Sandbox::new("c");
    let mut server = sandbox.spawn();
    let (_, first) = call(&server, "c1", "versionThenTimer", "[]");
    check("c) first run spawned once", "1", &sandbox.spawns().len().to_string());

    start_action(&server, "c2", "versionThenTimer", "[]", "k-c");
    wait_until("the second ffmpeg to finish", 20, || sandbox.spawns().len() == 2);
    thread::sleep(Duration::from_millis(500));
    server.kill();

    let server = sandbox.spawn();
    let done = finished(&server, "k-c");
    check("c) status", "completed", done["status"].as_str().unwrap());
    check("c) recovery count", "1", &done["recoveryCount"].to_string());
    check("c) stdout equals the first run", &first, &done["response"]["body"].to_string());
    check("c) spawn log still shows one spawn for the killed run", "2", &sandbox.spawns().len().to_string());
}

fn node_reference() -> String {
    let home = std::env::var("HOME").unwrap();
    let node = format!("{home}/.local/share/mise/installs/node/24.22.1/bin/node");
    let out = Command::new(node)
        .arg("fixtures/external/run-in-node.mjs")
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .output()
        .expect("run node");
    assert!(out.status.success(), "node reference failed: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

#[test]
fn d_usearch_through_a_static_import_matches_node() {
    let sandbox = Sandbox::new("d");
    let server = sandbox.spawn();
    let (status, body) = call(&server, "d1", "vector", "[]");
    check("d) status", "200", &status.to_string());
    check("d) ids equal node 24.22.1", &node_reference(), &body);
}

#[test]
fn e_vector_replay_runs_no_native_call() {
    let sandbox = Sandbox::new("e");
    let mut server = sandbox.spawn();
    start_action(&server, "e1", "vectorThenTimer", "[]", "k-e");
    let live = wait_for_native_calls(&server);
    check("e) native calls ran live", "true", &(live > 0).to_string());
    server.kill();

    let server = sandbox.spawn();
    let done = finished(&server, "k-e");
    check("e) status", "completed", done["status"].as_str().unwrap());
    check("e) result equals node", &node_reference(), &done["response"]["body"].to_string());
    check("e) native calls re-run on replay", "0", &native_runs(&server).to_string());
}

#[test]
fn f_native_handle_from_replay_is_dead() {
    let sandbox = Sandbox::new("f");
    let mut server = sandbox.spawn();
    start_action(&server, "f1", "vectorDead", "[]", "k-f");
    wait_for_native_calls(&server);
    server.kill();

    let server = sandbox.spawn();
    let done = finished(&server, "k-f");
    check("f) status", "failed", done["status"].as_str().unwrap());
    let reason = done["failureReason"].as_str().unwrap();
    check("f) reason names the dead handle", "true", &reason.contains("native handle from replay used after resume").to_string());
}

#[test]
fn h_exec_runs_sh_c_through_path_allow_and_replays_without_a_second_spawn() {
    let sandbox = Sandbox::new("h");
    let direct = Command::new("sh").args(["-c", "ffmpeg -version | head -1"]).output().unwrap();
    let direct = String::from_utf8(direct.stdout).unwrap();
    let mut server = sandbox.spawn();
    start_action(&server, "h1", "shellThenTimer", "[]", "k-h");
    wait_until("ffmpeg to be spawned by the shell", 20, || sandbox.spawns().len() == 1);
    thread::sleep(Duration::from_millis(500));
    server.kill();

    let server = sandbox.spawn();
    let done = finished(&server, "k-h");
    check("h) status", "completed", done["status"].as_str().unwrap());
    check("h) exec first line equals ffmpeg run directly", direct.trim_end(), done["response"]["body"].as_str().unwrap().trim_end());
    check("h) replay spawned no second ffmpeg", "1", &sandbox.spawns().len().to_string());
}

// Regression caught: a dangling symlink in /scratch passed the canonicalize-based parent check, so writeFileSync
// followed it and created a file outside /scratch.
#[test]
fn i_write_through_a_dangling_scratch_symlink_is_refused() {
    let sandbox = Sandbox::new("i");
    let outside = sandbox.data.parent().unwrap().join("outside");
    let server = sandbox.spawn();
    let (status, body) = call(&server, "i1", "symlinkEscape", &format!("[\"{}\"]", outside.display()));
    check("i) status", "200", &status.to_string());
    check("i) write through the link fails", "\"EPERM\"", &body);
    check("i) nothing was created outside /scratch", "false", &outside.exists().to_string());
}

#[test]
fn g_children_get_no_host_environment() {
    let sandbox = Sandbox::new("g");
    let server = sandbox.spawn();
    let (status, body) = call(&server, "g1", "environment", "[]");
    check("g) status", "200", &status.to_string());
    let printed: String = serde_json::from_str(&body).unwrap();
    let names: Vec<&str> = printed.lines().filter_map(|line| line.split_once('=').map(|(name, _)| name)).collect();
    check("g) HOME absent", "false", &names.contains(&"HOME").to_string());
    check("g) USER absent", "false", &names.contains(&"USER").to_string());
    check("g) PATH present", "true", &names.contains(&"PATH").to_string());
}

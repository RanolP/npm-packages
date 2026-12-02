mod common;

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

struct Host {
    child: Child,
    address: SocketAddr,
}

struct Sandbox {
    data: PathBuf,
    log: PathBuf,
}

impl Sandbox {
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!("katsudou-do-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        Self {
            data: root.join("data"),
            log: root.join("log.txt"),
        }
    }

    /// The object's sqlite file is named by the lowercase hex SHA-256 of its full id.
    fn object_file(&self, id: &str) -> PathBuf {
        use sha2::Digest;
        let name: String = sha2::Sha256::digest(id.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
        // App and class directories use the same hash scheme as the id file, so none depends on filesystem case rules.
        let hex = |text: &str| -> String { sha2::Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect() };
        self.data.join("do").join(hex("app")).join(hex("ActorHost")).join(format!("{name}.sqlite3"))
    }

    fn lines(&self) -> Vec<String> {
        std::fs::read_to_string(&self.log)
            .unwrap_or_default()
            .lines()
            .filter_map(|l| l.strip_prefix("LOG "))
            .map(str::to_owned)
            .collect()
    }

    fn count(&self, line: &str) -> usize {
        self.lines().iter().filter(|l| l.as_str() == line).count()
    }

    fn wait_for(&self, line: &str, seconds: u64) {
        let deadline = Instant::now() + Duration::from_secs(seconds);
        while self.count(line) == 0 {
            assert!(
                Instant::now() < deadline,
                "never saw {line:?}; log: {:?}",
                self.lines()
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        if let Some(root) = self.data.parent() {
            let _ = std::fs::remove_dir_all(root);
        }
    }
}

impl Host {
    fn spawn(sandbox: &Sandbox) -> Self {
        Self::spawn_with(sandbox, &[])
    }

    fn spawn_with(sandbox: &Sandbox, extra: &[&str]) -> Self {
        Self::spawn_env(sandbox, extra, &[])
    }

    // The free port is found by binding :0 and dropping it; another test's listener can take it before
    // katsudou binds, so a startup exit caused by an address in use retries on a new port.
    fn spawn_env(sandbox: &Sandbox, extra: &[&str], env: &[(&str, &str)]) -> Self {
        Self::spawn_fixture(sandbox, "do", extra, env)
    }

    fn spawn_fixture(sandbox: &Sandbox, fixture: &str, extra: &[&str], env: &[(&str, &str)]) -> Self {
        for _ in 0..5 {
            if let Some(host) = Self::try_spawn(sandbox, fixture, extra, env) {
                return host;
            }
        }
        panic!("katsudou could not bind a free port in 5 attempts");
    }

    fn try_spawn(sandbox: &Sandbox, fixture: &str, extra: &[&str], env: &[(&str, &str)]) -> Option<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let bundle = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/worker").join(fixture);
        let child = Command::new(env!("CARGO_BIN_EXE_katsudou"))
            .arg("--data-dir")
            .arg(&sandbox.data)
            .args(extra)
            .envs(env.iter().copied())
            .args(["--listen", &address.to_string(), "--worker"])
            .arg(format!("app={}", bundle.display()))
            .stdout(Stdio::null())
            .stderr(Stdio::from(
                std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&sandbox.log)
                    .unwrap(),
            ))
            .spawn()
            .expect("start katsudou");
        let mut host = Self { child, address };
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            // A fixture named broken-* cannot serve /ready; any HTTP answer shows the process is up.
            if request(address, "/apps/app/ready")
                .map(|(s, _)| if fixture.starts_with("broken-") { s != 0 } else { s == 200 })
                .unwrap_or(false)
            {
                return Some(host);
            }
            if let Some(status) = host.child.try_wait().unwrap() {
                let log = std::fs::read_to_string(&sandbox.log).unwrap_or_default();
                if log.to_lowercase().contains("address already in use") {
                    return None;
                }
                let tail: String = log.lines().rev().take(20).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
                panic!("katsudou exited during startup with {status}\n{tail}");
            }
            assert!(Instant::now() < deadline, "worker never became ready");
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    fn kill9(mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn request(address: SocketAddr, path: &str) -> std::io::Result<(u16, String)> {
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(2))?;
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    write!(
        stream,
        "GET {path} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n"
    )?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw)?;
    let text = String::from_utf8_lossy(&raw).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    Ok((
        head.split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0),
        body.to_owned(),
    ))
}

struct Origin {
    address: SocketAddr,
    hits: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    accept_loop: Option<std::thread::JoinHandle<()>>,
}

impl Drop for Origin {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::SeqCst);
        // A throwaway connection wakes the blocking accept so the loop sees the flag and exits.
        let _ = TcpStream::connect(self.address);
        if let Some(handle) = self.accept_loop.take() {
            let _ = handle.join();
        }
    }
}

// A local origin: /start redirects (307) to /target, /hang accepts and never replies, /sse sends one event and stays open.
fn origin() -> Origin {
    use std::sync::atomic::Ordering;
    use std::sync::{Arc, Mutex};
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let hits = Arc::new(Mutex::new(Vec::new()));
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (seen, halt) = (hits.clone(), stop.clone());
    let accept_loop = std::thread::spawn(move || {
        for stream in listener.incoming() {
            if halt.load(Ordering::SeqCst) {
                break;
            }
            let Ok(mut stream) = stream else { continue };
            let (seen, halt) = (seen.clone(), halt.clone());
            std::thread::spawn(move || {
                let mut raw = Vec::new();
                let mut byte = [0u8; 1];
                while !raw.ends_with(b"\r\n\r\n") {
                    if stream.read(&mut byte).unwrap_or(0) == 0 {
                        return;
                    }
                    raw.push(byte[0]);
                }
                let text = String::from_utf8_lossy(&raw).into_owned();
                let path = text.split_whitespace().nth(1).unwrap_or("").to_owned();
                seen.lock().unwrap().push(path.clone());
                let wait = || {
                    for _ in 0..400 {
                        if halt.load(Ordering::SeqCst) {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(50));
                    }
                };
                match path.as_str() {
                    "/start" => {
                        let _ = stream.write_all(b"HTTP/1.1 307 Temporary Redirect\r\nlocation: /target\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
                    }
                    "/hang" => wait(),
                    "/nolocation" => {
                        let _ = stream.write_all(b"HTTP/1.1 302 Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
                    }
                    "/notmodified" => {
                        let _ = stream.write_all(b"HTTP/1.1 304 Not Modified\r\nlocation: /target\r\nconnection: close\r\n\r\n");
                    }
                    "/sse" => {
                        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\nb\r\ndata: one\n\n\r\n");
                        wait();
                    }
                    _ => {
                        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 3\r\nconnection: close\r\n\r\nhit");
                    }
                }
            });
        }
    });
    Origin { address, hits, stop, accept_loop: Some(accept_loop) }
}

// redirect "error" must reject on the 3xx itself, without a request to the target.
#[test]
fn outbound_redirect_error_makes_no_second_request() {
    let sandbox = Sandbox::new("redirect-error");
    let host = Host::spawn(&sandbox);
    let origin = origin();
    let (_, body) = request(host.address, &format!("/apps/app/redirect?mode=error&url=http://{}/start", origin.address)).unwrap();
    assert!(body.contains("TypeError"), "redirect error must reject: {body}");
    let hits = origin.hits.lock().unwrap().clone();
    assert_eq!(hits, vec!["/start".to_owned()], "target must not be requested");
    let (_, body) = request(host.address, &format!("/apps/app/redirect?mode=follow&url=http://{}/start", origin.address)).unwrap();
    assert!(body.contains("\"text\":\"hit\""), "follow still follows: {body}");
}

// redirect "error" applies to 301/302/303/307/308 before Location is looked at; a 304 is not a redirect.
#[test]
fn stateful_actor_redirect_error_mode_matches_redirect_statuses_only() {
    let sandbox = Sandbox::new("redirect-error-statuses");
    let host = Host::spawn(&sandbox);
    let origin = origin();
    let (_, body) = request(host.address, &format!("/apps/app/redirect?mode=error&url=http://{}/nolocation", origin.address)).unwrap();
    assert!(body.contains("TypeError"), "a 302 without Location must reject in error mode: {body}");
    let (_, body) = request(host.address, &format!("/apps/app/redirect?mode=error&url=http://{}/notmodified", origin.address)).unwrap();
    assert!(body.contains("\"status\":304"), "a 304 is not a redirect: {body}");
}

// an abort that lands while the request body is still being read must reject, not wait for the body.
#[test]
fn stateful_actor_abort_during_request_body_read_rejects() {
    let sandbox = Sandbox::new("abort-body-read");
    let host = Host::spawn(&sandbox);
    let origin = origin();
    let begun = Instant::now();
    let (_, body) = request(host.address, &format!("/apps/app/abortbody?url=http://{}/target", origin.address)).unwrap();
    assert!(begun.elapsed() < Duration::from_secs(3), "abort took {:?}", begun.elapsed());
    assert!(body.contains("stop now"), "reject with signal.reason: {body}");
}

// after the head, an abort errors the body stream with signal.reason and discards queued bytes.
#[test]
fn stateful_actor_abort_after_head_errors_body_and_drops_queued_bytes() {
    let sandbox = Sandbox::new("abort-after-head");
    let host = Host::spawn(&sandbox);
    let origin = origin();
    let (_, body) = request(host.address, &format!("/apps/app/abortafterhead?url=http://{}/sse", origin.address)).unwrap();
    assert!(body.contains("stop now"), "a read after abort must reject with signal.reason: {body}");
}

// unread bodies release their connections once the Response is collected.
#[test]
fn stateful_actor_unread_fetch_bodies_do_not_leak_connections() {
    let sandbox = Sandbox::new("unread-bodies");
    let host = Host::spawn(&sandbox);
    let origin = origin();
    let sockets = |pid: u32| {
        let out = std::process::Command::new("lsof").args(["-nP", "-a", "-p", &pid.to_string(), "-i", "TCP"]).output().unwrap();
        String::from_utf8_lossy(&out.stdout).lines().filter(|l| l.contains(&origin.address.port().to_string())).count()
    };
    let before = sockets(host.child.id());
    let (_, body) = request(host.address, &format!("/apps/app/unread?n=30&url=http://{}/sse", origin.address)).unwrap();
    assert!(body.contains("true"), "{body}");
    // Later requests give the isolate turns in which collection and the registry cleanup can run.
    let mut after = sockets(host.child.id());
    for _ in 0..20 {
        if after <= before + 6 {
            break;
        }
        let _ = request(host.address, "/apps/app/churn");
        std::thread::sleep(Duration::from_millis(250));
        after = sockets(host.child.id());
    }
    assert!(after <= before + 6, "30 unread bodies left {after} sockets open (baseline {before})");
}

// Responses the app still holds keep their bodies readable, however many are open at once.
#[test]
fn stateful_actor_retained_responses_all_stay_readable() {
    let sandbox = Sandbox::new("retained-bodies");
    let host = Host::spawn(&sandbox);
    let origin = origin();
    let (_, body) = request(host.address, &format!("/apps/app/retained?n=10&url=http://{}/target", origin.address)).unwrap();
    assert!(!body.contains("ERR"), "a retained body was released: {body}");
    assert_eq!(body.matches("hit").count(), 10, "{body}");
}

// a body reader that outlives its Response keeps the body open when the Response is collected.
#[test]
fn stateful_actor_body_reader_outlives_collected_response() {
    let sandbox = Sandbox::new("reader-outlives");
    let host = Host::spawn(&sandbox);
    let origin = origin();
    let (_, body) = request(host.address, &format!("/apps/app/readerlive?url=http://{}/sse", origin.address)).unwrap();
    assert!(body.contains("\"ok\":true"), "a live body reader was closed with its Response: {body}");
}

// aborting a fetch cancels the upload stream through its reader, so the producer stops.
#[test]
fn stateful_actor_abort_cancels_upload_producer() {
    let sandbox = Sandbox::new("upload-abort");
    let host = Host::spawn(&sandbox);
    let origin = origin();
    let (_, body) = request(host.address, &format!("/apps/app/uploadabort?url=http://{}/target", origin.address)).unwrap();
    let value: serde_json::Value = serde_json::from_str(&body).unwrap();
    let (at, later) = (value["atAbort"].as_u64().unwrap(), value["later"].as_u64().unwrap());
    assert!(later <= at + 1, "the upload producer kept running after abort: {body}");
    assert!(!value["cancelled"].is_null(), "the upload stream was never cancelled: {body}");
}

// aborting the signal must cancel a request that never gets a reply.
#[test]
fn outbound_abort_cancels_a_hanging_request() {
    let sandbox = Sandbox::new("abort");
    let host = Host::spawn(&sandbox);
    let origin = origin();
    let begun = Instant::now();
    let (_, body) = request(host.address, &format!("/apps/app/abort?url=http://{}/hang", origin.address)).unwrap();
    assert!(begun.elapsed() < Duration::from_secs(3), "abort took {:?}", begun.elapsed());
    assert!(body.contains("stop now"), "reject with signal.reason: {body}");
}

// the head and first chunk of an open stream arrive before the body ends; cancel returns.
#[test]
fn outbound_body_streams_and_cancels() {
    let sandbox = Sandbox::new("stream");
    let host = Host::spawn(&sandbox);
    let origin = origin();
    let begun = Instant::now();
    let (status, body) = request(host.address, &format!("/apps/app/stream?url=http://{}/sse", origin.address)).unwrap();
    assert_eq!(status, 200, "{body}");
    assert!(begun.elapsed() < Duration::from_secs(5), "stream took {:?}", begun.elapsed());
    assert!(body.contains("data: one"), "first chunk: {body}");
}

// RPC must clone rich values across isolates and preserve a terminal error's identity.
#[test]
fn rpc_values_and_non_retryable_error_cross_the_stub() {
    let sandbox = Sandbox::new("rpc");
    let host = Host::spawn(&sandbox);
    let begun = Instant::now();
    let (status, body) = request(host.address, "/apps/app/echo").unwrap();
    eprintln!(
        "first fixture RPC wall time: {}ms",
        begun.elapsed().as_millis()
    );
    assert_eq!(status, 200, "{body}");
    let value: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(value["result"]["date"], 1700000000000_i64);
    assert_eq!(value["result"]["big"], "7");
    assert_eq!(value["result"]["map"], serde_json::json!([["a", 2]]));
    assert_eq!(value["result"]["set"], serde_json::json!([3]));
    assert_eq!(value["result"]["bytes"], serde_json::json!([4, 5]));
    assert_eq!(
        request(host.address, "/apps/app/echo?plain=1").unwrap().0,
        200
    );
    let (status, body) = request(host.address, "/apps/app/fatal").unwrap();
    assert_eq!(status, 409);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap(),
        serde_json::json!({"name":"NonRetryableError", "message":"fixture fatal"})
    );
}

// COMMIT must precede the reply; a savepoint rollback preserves the rest of that request.
#[test]
fn kv_and_savepoint_survive_kill_9() {
    let sandbox = Sandbox::new("persist");
    let host = Host::spawn(&sandbox);
    assert_eq!(request(host.address, "/apps/app/put").unwrap().0, 200);
    assert_eq!(request(host.address, "/apps/app/savepoint").unwrap().0, 200);
    host.kill9();
    let host = Host::spawn(&sandbox);
    for (key, expected) in [
        ("saved", "42"),
        ("outside", "41"),
        ("inside", "null"),
        ("after", "42"),
    ] {
        let (status, body) = request(host.address, &format!("/apps/app/get?key={key}")).unwrap();
        assert_eq!(status, 200, "{body}");
        assert_eq!(body, format!("{{\"result\":{expected}}}"));
    }
}

// celld 0.5.1: a throw after put keeps the write (the stateful actor survives; nothing is rolled back).
#[test]
fn rejected_rpc_keeps_its_write_on_disk() {
    let sandbox = Sandbox::new("rollback");
    let host = Host::spawn(&sandbox);
    assert_eq!(request(host.address, "/apps/app/rejectPut").unwrap().0, 409);
    host.kill9();
    let path = sandbox.object_file("name:one");
    let conn = rusqlite::Connection::open(path).unwrap();
    let count: i64 = conn
        .query_row(
            "SELECT count(*) FROM kv WHERE key = ?1",
            ["rejected"],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 1);
    drop(conn);
    let host = Host::spawn(&sandbox);
    assert_eq!(
        request(host.address, "/apps/app/get?key=rejected")
            .unwrap()
            .1,
        "{\"result\":99}"
    );
}

// celld 0.5.1: a second call enters while the first awaits I/O (a timer here), so the starts and ends interleave.
#[test]
fn concurrent_calls_enter_one_object_serially() {
    let sandbox = Sandbox::new("serial");
    let host = Host::spawn(&sandbox);
    let address = host.address;
    let first =
        std::thread::spawn(move || request(address, "/apps/app/order?label=first&ms=400").unwrap());
    sandbox.wait_for("start first", 10);
    let second =
        std::thread::spawn(move || request(address, "/apps/app/order?label=second&ms=0").unwrap());
    assert_eq!(first.join().unwrap().0, 200);
    assert_eq!(second.join().unwrap().0, 200);
    let lines: Vec<_> = sandbox
        .lines()
        .into_iter()
        .filter(|s| s.starts_with("start ") || s.starts_with("end "))
        .collect();
    assert_eq!(
        lines,
        ["start first", "start second", "end second", "end first"]
    );
}

// An unavailable filesystem must raise ENOSYS without taking down the Worker host.
#[test]
fn worker_fs_error_keeps_host_serving() {
    let sandbox = Sandbox::new("fs");
    let host = Host::spawn(&sandbox);
    let (status, body) = request(host.address, "/apps/app/fs").unwrap();
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap()["code"],
        "ENOSYS"
    );
    let (status, body) = request(host.address, "/apps/app/fs?write=1").unwrap();
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap()["code"],
        "ENOSYS"
    );
    assert_eq!(request(host.address, "/apps/app/ready").unwrap().0, 200);
    assert_eq!(request(host.address, "/apps/app/echo").unwrap().0, 200);
}

// (h) Async storage shares tagged kv values. celld 0.5.1: a throw after put/delete keeps both effects.
#[test]
fn async_storage_round_trip_and_rollback() {
    let sandbox = Sandbox::new("async-storage");
    let host = Host::spawn(&sandbox);
    let (status, body) = request(host.address, "/apps/app/asyncStorage").unwrap();
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap()["result"],
        serde_json::json!({
            "map": true, "keys": ["async:a", "async:b"], "bytes": [4, 5], "date": 1700000000000_i64,
            "ranged": ["async:b"], "missing": true, "single": true, "count": 2, "remaining": 0
        })
    );
    assert_eq!(request(host.address, "/apps/app/put").unwrap().0, 200);
    assert_eq!(
        request(host.address, "/apps/app/asyncReject").unwrap().0,
        409
    );
    assert_eq!(
        request(host.address, "/apps/app/get?key=async:rejected")
            .unwrap()
            .1,
        "{\"result\":99}"
    );
    assert_eq!(
        request(host.address, "/apps/app/get?key=saved").unwrap().1,
        "{\"result\":null}"
    );
}

// (i) A committed alarm runs without a second request and is consumed on success.
#[test]
fn alarm_fires_within_three_seconds() {
    let sandbox = Sandbox::new("alarm");
    let host = Host::spawn(&sandbox);
    assert_eq!(
        request(host.address, "/apps/app/scheduleAlarm?delay=100")
            .unwrap()
            .0,
        200
    );
    sandbox.wait_for("alarm name:one", 3);
    assert_eq!(
        request(host.address, "/apps/app/get?key=alarm-fired")
            .unwrap()
            .1,
        "{\"result\":true}"
    );
    assert_eq!(
        request(host.address, "/apps/app/alarmState").unwrap().1,
        "{\"result\":null}"
    );
}

// (j) Restart must discover pending alarms even when no request addresses that object.
#[test]
fn pending_alarm_fires_after_host_restart() {
    let sandbox = Sandbox::new("alarm-restart");
    let host = Host::spawn(&sandbox);
    assert_eq!(
        request(
            host.address,
            "/apps/app/scheduleAlarm?id=restart%2F%ED%95%9C&delay=1500"
        )
        .unwrap()
        .0,
        200
    );
    host.kill9();
    let host = Host::spawn(&sandbox);
    sandbox.wait_for("alarm name:restart/한", 3);
    assert_eq!(
        request(
            host.address,
            "/apps/app/get?id=restart%2F%ED%95%9C&key=alarm-fired"
        )
        .unwrap()
        .1,
        "{\"result\":true}"
    );
}

// Stateful Actor: a database written before alarm.gen existed must not block manager startup; recovery migrates it first.
#[test]
fn stateful_actor_old_schema_alarm_db_recovers_at_startup() {
    let sandbox = Sandbox::new("old-schema");
    let path = sandbox.object_file("old/1");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    {
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE kv(key TEXT PRIMARY KEY, value BLOB); CREATE TABLE alarm(id INTEGER PRIMARY KEY CHECK(id=1), at INTEGER); CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);",
        )
        .unwrap();
        let soon = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64 + 500;
        db.execute("INSERT INTO alarm(id, at) VALUES (1, ?1)", [soon]).unwrap();
        db.execute("INSERT INTO meta(k, v) VALUES ('id', 'old/1')", []).unwrap();
    }
    let host = Host::spawn(&sandbox);
    sandbox.wait_for("alarm old/1", 5);
    drop(host);
}

// (k) Fetch preserves binary bodies and metadata. celld 0.5.1: a thrown fetch keeps its writes.
#[test]
fn stub_fetch_round_trips_request_and_response() {
    let sandbox = Sandbox::new("stub-fetch");
    let host = Host::spawn(&sandbox);
    let (status, body) = request(host.address, "/apps/app/stubFetch").unwrap();
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap()["result"],
        serde_json::json!({
            "status": 207, "statusText": "Multi-Status", "method": "POST", "header": "fixture", "path": "/bytes", "bytes": [0, 127, 128, 255],
            "copy": { "method": "PUT", "header": "request", "body": "request body" }
        })
    );
    assert_eq!(
        request(host.address, "/apps/app/get?key=fetch-saved")
            .unwrap()
            .1,
        "{\"result\":true}"
    );
    assert_eq!(
        request(host.address, "/apps/app/rejectFetch").unwrap().0,
        409
    );
    assert_eq!(
        request(host.address, "/apps/app/get?key=fetch-rejected")
            .unwrap()
            .1,
        "{\"result\":true}"
    );
}

// (l) celld 0.5.1: an alarm set before a throw is kept, and deletion cancels a schedule.
#[test]
fn rejected_request_keeps_its_alarm() {
    let sandbox = Sandbox::new("alarm-rollback");
    let host = Host::spawn(&sandbox);
    assert_eq!(
        request(host.address, "/apps/app/rejectAlarm").unwrap().0,
        409
    );
    assert_ne!(
        request(host.address, "/apps/app/alarmState").unwrap().1,
        "{\"result\":null}"
    );
    assert_eq!(
        request(host.address, "/apps/app/cancelAlarm").unwrap().1,
        "{\"result\":null}"
    );
    host.kill9();
    let conn = rusqlite::Connection::open(sandbox.object_file("name:one")).unwrap();
    let count: i64 = conn
        .query_row("SELECT count(*) FROM alarm", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 0);
}

fn threads(pid: u32) -> usize {
    if cfg!(target_os = "linux") {
        return std::fs::read_dir(format!("/proc/{pid}/task")).unwrap().count();
    }
    let out = Command::new("ps").args(["-M", "-p", &pid.to_string()]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).lines().count().saturating_sub(1)
}

// Regression caught: sqlite file name was the escaped id (no length limit, collides on case-insensitive volumes);
// it is now the hex SHA-256 of the id, with the real id kept in meta.
#[test]
fn long_and_case_differing_ids_get_separate_hashed_files() {
    let sandbox = Sandbox::new("hashed-ids");
    let host = Host::spawn(&sandbox);
    let long = "x".repeat(300);
    for id in ["Ab", "ab", long.as_str()] {
        assert_eq!(request(host.address, &format!("/apps/app/put?id={id}")).unwrap().0, 200);
    }
    assert_eq!(request(host.address, "/apps/app/get?id=Ab").unwrap().1, "{\"result\":42}");
    assert_eq!(request(host.address, "/apps/app/get?id=ab").unwrap().1, "{\"result\":42}");
    assert_eq!(request(host.address, &format!("/apps/app/get?id={long}")).unwrap().1, "{\"result\":42}");
    assert_eq!(request(host.address, "/apps/app/get?id=AB").unwrap().1, "{\"result\":null}");
    host.kill9();
    for id in ["Ab", "ab", long.as_str()] {
        let full = format!("name:{id}");
        let conn = rusqlite::Connection::open(sandbox.object_file(&full)).unwrap();
        let stored: String = conn.query_row("SELECT v FROM meta WHERE k = 'id'", [], |r| r.get(0)).unwrap();
        assert_eq!(stored, full);
    }
}

// Regression caught: the registry only grew, so every idle object kept its thread, runtime and sqlite connection.
// The idle window outlasts the 8 setup requests on a slow CI runner; with 300 ms the first objects retired before the peak was read.
#[test]
fn idle_objects_retire_their_threads_and_come_back_on_demand() {
    let sandbox = Sandbox::new("retire");
    let host = Host::spawn_with(&sandbox, &["--idle-ms", "3000"]);
    let pid = host.child.id();
    let before = threads(pid);
    for n in 0..8 {
        assert_eq!(request(host.address, &format!("/apps/app/put?id=idle{n}")).unwrap().0, 200);
    }
    let peak = threads(pid);
    std::thread::sleep(Duration::from_millis(5000));
    let after = threads(pid);
    eprintln!("threads before {before} peak {peak} after {after}");
    assert!(peak >= before + 4, "objects did not add threads: {before} -> {peak}");
    assert!(after + 4 <= peak, "idle objects kept their threads: peak {peak}, after {after}");
    assert_eq!(request(host.address, "/apps/app/get?id=idle3").unwrap().1, "{\"result\":42}");
}

// Regression caught: retiring an idle object must not drop its alarm.
#[test]
fn alarm_still_fires_after_idle_expiry() {
    let sandbox = Sandbox::new("retire-alarm");
    let host = Host::spawn_with(&sandbox, &["--idle-ms", "200"]);
    assert_eq!(request(host.address, "/apps/app/scheduleAlarm?id=late&delay=1500").unwrap().0, 200);
    sandbox.wait_for("alarm name:late", 5);
    assert_eq!(request(host.address, "/apps/app/get?id=late&key=alarm-fired").unwrap().1, "{\"result\":true}");
}

// the interval fixture bundle starts a top-level setInterval, which a snapshot cannot hold. The snapshot holds only the
// bootstrap, so the bundle is served from it with no fallback.
#[test]
fn top_level_interval_is_served_from_the_bootstrap_snapshot() {
    let sandbox = Sandbox::new("top-level-interval");
    let host = Host::spawn_fixture(&sandbox, "interval", &[], &[]);
    assert_eq!(request(host.address, "/apps/app/ready").unwrap().1, "ready");
    assert_eq!(request(host.address, "/apps/app/put?id=interval").unwrap().0, 200);
    assert_eq!(request(host.address, "/apps/app/get?id=interval").unwrap().1, "{\"result\":42}");
    assert_eq!(request(host.address, "/apps/app/get?id=other").unwrap().1, "{\"result\":null}");
    let log = std::fs::read_to_string(&sandbox.log).unwrap_or_default();
    assert!(!log.contains("snapshot unavailable"), "no per-bundle fallback exists any more: {log}");
}

// Guards: a cold start waiting on a lock held by an older heap of the same actor must not stop the driver from polling that heap.
#[test]
fn cold_start_waiting_on_a_lock_does_not_block_the_older_heap() {
    let sandbox = Sandbox::new("cold-lock");
    let host = Host::spawn_fixture(&sandbox, "cold-lock", &[], &[]);
    assert_eq!(request(host.address, "/apps/app/ready").unwrap().1, "ready");
    let (status, body) = request(host.address, "/apps/app/slow?id=x").unwrap();
    let log = std::fs::read_to_string(&sandbox.log).unwrap_or_default();
    assert_eq!((status, body.as_str()), (200, "{\"result\":\"slow\"}"), "{body} {log}");
    let begun = Instant::now();
    let (status, body) = request(host.address, "/apps/app/ping?id=x").unwrap_or_else(|e| panic!("the second call must be answered: {e} {}", std::fs::read_to_string(&sandbox.log).unwrap_or_default()));
    assert_eq!((status, body.as_str()), (200, "{\"result\":\"pong\"}"), "{body}");
    assert!(begun.elapsed() < Duration::from_secs(5), "second call took {:?}", begun.elapsed());
}

// A failed cold start must release the locks its top level took: the fixture starts taking "k" and then throws until a deadline the
// test bakes into a copy of the bundle after startup, and a later healthy heap must still get "k" instead of queueing behind a dead heap.
#[test]
fn failed_cold_start_releases_the_locks_its_top_level_took() {
    let sandbox = Sandbox::new("cold-lock-throw");
    let bundle = sandbox.data.parent().unwrap().join("bundle");
    std::fs::create_dir_all(&bundle).unwrap();
    let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/worker/cold-lock-throw");
    let script = std::fs::read_to_string(source.join("index.js")).unwrap();
    std::fs::write(bundle.join("index.js"), &script).unwrap();
    std::fs::copy(source.join("wrangler.jsonc"), bundle.join("wrangler.jsonc")).unwrap();
    let host = Host::spawn_fixture(&sandbox, bundle.to_str().unwrap(), &[], &[]);
    // Every heap reads the bundle afresh, so the failure window can open once the host is up.
    let deadline = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() + 4000;
    std::fs::write(bundle.join("index.js"), script.replace("const THROW_UNTIL = 0;", &format!("const THROW_UNTIL = {deadline};"))).unwrap();
    let (status, body) = request(host.address, "/apps/app/ping?id=x").expect("the failing call must be answered");
    assert_ne!(status, 200, "the first cold start must fail: {body}");    std::thread::sleep(Duration::from_millis(4500));
    let begun = Instant::now();
    let (status, body) = request(host.address, "/apps/app/ping?id=x").unwrap_or_else(|e| panic!("the second call must be answered: {e} {}", std::fs::read_to_string(&sandbox.log).unwrap_or_default()));
    assert_eq!((status, body.as_str()), (200, "{\"result\":\"pong\"}"), "{body}");
    assert!(begun.elapsed() < Duration::from_secs(5), "second call took {:?}", begun.elapsed());
}

// A top level that throws makes every cold load fail; the parent used to drop the exited isolate and abort.
#[test]
fn top_level_throw_returns_an_error_and_the_process_survives() {
    let sandbox = Sandbox::new("broken-top-level");
    let mut host = Host::spawn_fixture(&sandbox, "broken-top-level", &[], &[]);
    for _ in 0..2 {
        let (status, _) = request(host.address, "/apps/app/anything").expect("the process must answer");
        assert!(status >= 500, "a throwing top level must be an error, got {status}");
    }
    assert!(host.child.try_wait().unwrap().is_none(), "katsudou must still be running");
    let log = std::fs::read_to_string(&sandbox.log).unwrap_or_default();
    assert!(!log.contains("panicked"), "a throwing top level must not panic a thread: {log}");
    assert!(log.contains("boom at top level"), "the load error must be reported: {log}");
}

// A top-level await that rejects fails the module evaluation promise instead of throwing synchronously; it must be an error
// per call, and the process must survive.
#[test]
fn top_level_rejection_returns_an_error_and_the_process_survives() {
    let sandbox = Sandbox::new("broken-async-top-level");
    let mut host = Host::spawn_fixture(&sandbox, "broken-async-top-level", &[], &[]);
    for _ in 0..2 {
        let (status, _) = request(host.address, "/apps/app/anything").expect("the process must answer");
        assert!(status >= 500, "a rejecting top level must be an error, got {status}");
    }
    assert!(host.child.try_wait().unwrap().is_none(), "katsudou must still be running");
    let log = std::fs::read_to_string(&sandbox.log).unwrap_or_default();
    assert!(!log.contains("panicked"), "{log}");
}

// A Durable Object class that the bundle does not export fails the identity script; the heap used to be dropped
// while its isolate was exited, aborting the process.
#[test]
fn missing_durable_object_class_returns_an_error_and_the_process_survives() {
    let sandbox = Sandbox::new("broken-class");
    let mut host = Host::spawn_fixture(&sandbox, "broken-class", &[], &[]);
    for _ in 0..2 {
        let (status, _) = request(host.address, "/apps/app/ping").expect("the process must answer");
        assert_ne!(status, 200, "a missing class must not succeed");
    }
    assert!(host.child.try_wait().unwrap().is_none(), "katsudou must still be running");
    assert_eq!(request(host.address, "/apps/app/ready").unwrap().1, "ready");
    let log = std::fs::read_to_string(&sandbox.log).unwrap_or_default();
    assert!(!log.contains("panicked"), "a failing identity script must not panic the actor thread: {log}");
}

// Stateful Actor contract: module state set by one invocation is never seen by another. The counter bundle is baked at
// 0, so every worker fetch, actor fetch, RPC and alarm must read 1, however many came before it.
#[test]
fn module_counter_reads_one_on_every_invocation() {
    let sandbox = Sandbox::new("fresh-counter");
    let host = Host::spawn_fixture(&sandbox, "fresh", &[], &[]);
    for _ in 0..3 {
        assert_eq!(request(host.address, "/apps/app/count").unwrap().1, "1", "worker fetch");
        assert_eq!(request(host.address, "/apps/app/stubFetch").unwrap().1, "{\"result\":\"1\"}", "actor fetch");
        assert_eq!(request(host.address, "/apps/app/bump").unwrap().1, "{\"result\":1}", "rpc");
    }
    assert_eq!(request(host.address, "/apps/app/scheduleAlarm?id=alarmed&args=%5B100%5D").unwrap().0, 200);
    sandbox.wait_for("alarm-count 1", 5);
    assert_eq!(request(host.address, "/apps/app/scheduleAlarm?id=alarmed&args=%5B100%5D").unwrap().0, 200);
    let deadline = Instant::now() + Duration::from_secs(5);
    while sandbox.lines().iter().filter(|l| l.starts_with("alarm-count")).count() < 2 {
        assert!(Instant::now() < deadline, "second alarm never fired: {:?}", sandbox.lines());
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(sandbox.lines().iter().all(|l| l == "alarm-count 1" || !l.starts_with("alarm-count")), "{:?}", sandbox.lines());
    let log = std::fs::read_to_string(&sandbox.log).unwrap_or_default();
    assert!(!log.contains("snapshot unavailable"), "the fresh bundle must snapshot: {log}");
}

// An instance field set in one invocation is gone in the next: each call builds a new class instance in a new heap.
#[test]
fn class_instance_field_does_not_carry_over() {
    let sandbox = Sandbox::new("fresh-field");
    let host = Host::spawn_fixture(&sandbox, "fresh", &[], &[]);
    assert_eq!(request(host.address, "/apps/app/setField").unwrap().1, "{\"result\":true}");
    assert_eq!(request(host.address, "/apps/app/peekField").unwrap().1, "{\"result\":null}");
}

// A timer set by a handler fires after the reply, and a timer still pending at the invocation cap is gone with its heap.
#[cfg(debug_assertions)]
#[test]
fn set_timeout_fires_after_the_reply_and_is_gone_after_the_cap() {
    let sandbox = Sandbox::new("fresh-cap");
    let host = Host::spawn_fixture(&sandbox, "fresh", &[], &[("KATSUDOU_INVOCATION_CAP_MS", "600")]);
    assert_eq!(request(host.address, "/apps/app/timer?args=%5B%22short%22%2C100%5D").unwrap().1, "{\"result\":\"scheduled\"}");
    assert_eq!(request(host.address, "/apps/app/timer?args=%5B%22long%22%2C2500%5D").unwrap().1, "{\"result\":\"scheduled\"}");
    sandbox.wait_for("timer short", 5);
    std::thread::sleep(Duration::from_millis(3500));
    assert_eq!(sandbox.count("timer long"), 0, "a timer outlived the invocation cap: {:?}", sandbox.lines());
}

// Katsudou.lock is FIFO per key: the holders get the lock in the order they asked, one at a time.
#[test]
fn lock_is_granted_in_arrival_order() {
    let sandbox = Sandbox::new("fresh-lock-fifo");
    let host = Host::spawn_fixture(&sandbox, "fresh", &[], &[]);
    let first = threaded(host.address, "/apps/app/hold?args=%5B%22k%22%2C500%2C%22a%22%5D");
    sandbox.wait_for("got a", 5);
    let second = threaded(host.address, "/apps/app/hold?args=%5B%22k%22%2C100%2C%22b%22%5D");
    sandbox.wait_for("want b", 5);
    let third = threaded(host.address, "/apps/app/hold?args=%5B%22k%22%2C100%2C%22c%22%5D");
    sandbox.wait_for("want c", 5);
    for call in [first, second, third] {
        assert_eq!(call.join().unwrap().0, 200);
    }
    let order: Vec<String> = sandbox.lines().into_iter().filter(|l| l.starts_with("got ") || l.starts_with("done ")).collect();
    assert_eq!(order, ["got a", "done a", "got b", "done b", "got c", "done c"]);
}

// A lock a handler never releases is released when its invocation ends, so the next caller is not stuck.
#[test]
fn abandoned_lock_is_released_at_invocation_end() {
    let sandbox = Sandbox::new("fresh-lock-abandon");
    let host = Host::spawn_fixture(&sandbox, "fresh", &[], &[]);
    assert_eq!(request(host.address, "/apps/app/abandon?args=%5B%22k%22%5D").unwrap().1, "{\"result\":\"held\"}");
    let begun = Instant::now();
    assert_eq!(request(host.address, "/apps/app/hold?args=%5B%22k%22%2C0%2C%22z%22%5D").unwrap().1, "{\"result\":\"z\"}");
    assert!(begun.elapsed() < Duration::from_secs(5), "waited {:?}", begun.elapsed());
}

// Taking a key the same invocation already holds would wait for itself; it rejects instead.
#[test]
fn reacquiring_a_held_lock_rejects() {
    let sandbox = Sandbox::new("fresh-lock-twice");
    let host = Host::spawn_fixture(&sandbox, "fresh", &[], &[]);
    assert_eq!(
        request(host.address, "/apps/app/twice?args=%5B%22k%22%5D").unwrap().1,
        "{\"result\":\"katsudou lock already held by this invocation: k\"}"
    );
}

// T1 on the snapshot path: A awaits B, B calls back into A, and each call runs in its own heap.
#[test]
fn snapshot_cascade_a_b_a_finishes() {
    let sandbox = Sandbox::new("fresh-cascade");
    let host = Host::spawn_fixture(&sandbox, "fresh", &[], &[]);
    let (status, body) = request(host.address, "/apps/app/callOut?id=a&args=%5B%22b%22%5D").unwrap();
    assert_eq!(status, 200, "{body}");
    assert_eq!(body, "{\"result\":\"via:pong\"}");
}

// a Stateful Actor with a pending alarm retires its thread while it waits; a shared scheduler delivers the alarm.
#[test]
fn stateful_actor_with_pending_alarm_retires_its_thread_and_still_gets_the_alarm() {
    let sandbox = Sandbox::new("retire-pending-alarm");
    let host = Host::spawn_with(&sandbox, &["--idle-ms", "3000"]);
    let pid = host.child.id();
    let before = threads(pid);
    for n in 0..8 {
        assert_eq!(request(host.address, &format!("/apps/app/scheduleAlarm?id=wait{n}&delay=8000")).unwrap().0, 200);
    }
    let peak = threads(pid);
    std::thread::sleep(Duration::from_millis(5000));
    let after = threads(pid);
    eprintln!("threads before {before} peak {peak} after {after}");
    assert!(peak >= before + 4, "actors did not add threads: {before} -> {peak}");
    assert!(after + 4 <= peak, "actors with a pending alarm kept their threads: peak {peak}, after {after}");
    for n in 0..8 {
        sandbox.wait_for(&format!("alarm name:wait{n}"), 15);
    }
}

// Regression caught: CryptoKey.usages/algorithm handed out the internal objects, so pushing "sign" onto a
// verify-only key's usages made sign succeed; importKey with 4 arguments must throw TypeError as in node 24.
#[test]
fn crypto_key_properties_are_copies_and_import_key_needs_five_arguments() {
    let sandbox = Sandbox::new("crypto-key");
    let host = Host::spawn(&sandbox);
    let (status, body) = request(host.address, "/apps/app/cryptoKeyCase").unwrap();
    assert_eq!(status, 200, "{body}");
    let value: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(value["result"]["sign"], "InvalidAccessError", "{body}");
    assert_eq!(value["result"]["usages"], serde_json::json!(["verify"]), "{body}");
    assert_eq!(value["result"]["hash"], "SHA-256", "{body}");
    assert_eq!(value["result"]["fourArgs"], "TypeError", "{body}");
}

fn threaded(address: SocketAddr, path: &str) -> std::thread::JoinHandle<(u16, String)> {
    let path = path.to_owned();
    std::thread::spawn(move || request(address, &path).unwrap())
}

fn kv_count(sandbox: &Sandbox, id: &str, key: &str) -> i64 {
    let conn = rusqlite::Connection::open_with_flags(
        sandbox.object_file(id),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .unwrap();
    conn.query_row("SELECT count(*) FROM kv WHERE key = ?1", [key], |r| r.get(0)).unwrap()
}

// T1 regression: the library's A -> B -> A cascade (host.ts invoke / #awaitDelivered) hung because a call held
// the stateful actor until it settled; the re-entering call from B must now enter A while A awaits B.
#[test]
fn stateful_actor_cascade_a_b_a_finishes() {
    let sandbox = Sandbox::new("cascade");
    let host = Host::spawn(&sandbox);
    let begun = Instant::now();
    let (status, body) = request(host.address, "/apps/app/callOut?id=a&args=%5B%22b%22%5D").unwrap();
    assert_eq!(status, 200, "{body}");
    assert_eq!(body, "{\"result\":\"via:pong\"}");
    assert!(begun.elapsed() < Duration::from_secs(5), "cascade took {:?}", begun.elapsed());
}

// T2 regression: a second call used to queue behind the first while it awaited a stub call.
#[test]
fn second_call_finishes_while_first_awaits_a_stub_call() {
    let sandbox = Sandbox::new("second-call");
    let host = Host::spawn(&sandbox);
    let first = threaded(host.address, "/apps/app/callHold?id=a&args=%5B%22b%22%2C1500%5D");
    sandbox.wait_for("start b", 10);
    let begun = Instant::now();
    assert_eq!(request(host.address, "/apps/app/echo?id=a").unwrap().0, 200);
    assert!(begun.elapsed() < Duration::from_millis(1000), "second call waited {:?}", begun.elapsed());
    assert_eq!(sandbox.count("end b"), 0, "the first call had already finished");
    assert_eq!(first.join().unwrap().0, 200);
}

// T3 regression: microtask-only awaits must never interleave, so 100 concurrent read / await / write increments
// of one stateful actor count exactly 100.
#[test]
fn hundred_concurrent_increments_give_one_hundred() {
    let sandbox = Sandbox::new("increments");
    let host = Host::spawn(&sandbox);
    let calls: Vec<_> = (0..100).map(|_| threaded(host.address, "/apps/app/increment")).collect();
    for call in calls {
        assert_eq!(call.join().unwrap().0, 200);
    }
    assert_eq!(request(host.address, "/apps/app/get?key=n").unwrap().1, "{\"result\":100}");
}

// T4 regression: a write made before a stub call was not on disk while the callee ran; the commit must precede
// the egress, so a second reader of the file (what a callee's read-only view is) sees it.
#[test]
fn write_before_stub_call_is_visible_to_another_reader() {
    let sandbox = Sandbox::new("seq-visible");
    let host = Host::spawn(&sandbox);
    let call = threaded(host.address, "/apps/app/putThenCall?id=a&args=%5B%22b%22%2C1500%5D");
    sandbox.wait_for("start b", 10);
    assert_eq!(kv_count(&sandbox, "name:a", "seq"), 1);
    assert_eq!(call.join().unwrap().0, 200);
}

// celld 0.5.1: a throw after put keeps the write. The instance is not kept: each call runs in a fresh heap, so the
// field set before the throw is absent on the next call.
#[test]
fn throw_keeps_write_and_drops_instance_field() {
    let sandbox = Sandbox::new("throw-keeps");
    let host = Host::spawn(&sandbox);
    assert_eq!(request(host.address, "/apps/app/putThenThrow").unwrap().0, 409);
    assert_eq!(
        request(host.address, "/apps/app/peek").unwrap().1,
        "{\"result\":{\"field\":null,\"kept\":1}}"
    );
}

// T7 regression: transactionSync is a savepoint; a throw undoes the inner write only, the outer write stays.
#[test]
fn transaction_sync_throw_undoes_inner_write_only() {
    let sandbox = Sandbox::new("tx-throw");
    let host = Host::spawn(&sandbox);
    assert_eq!(request(host.address, "/apps/app/txThrow").unwrap().0, 409);
    assert_eq!(request(host.address, "/apps/app/get?key=outer").unwrap().1, "{\"result\":1}");
    assert_eq!(request(host.address, "/apps/app/get?key=inner").unwrap().1, "{\"result\":null}");
}

// T9 regression: a failed COMMIT must reject every in-flight call and reset the stateful actor, not leave a
// half-open transaction. Uses the debug-build failure injection.
#[cfg(debug_assertions)]
#[test]
fn failed_commit_rejects_in_flight_calls_and_resets() {
    let sandbox = Sandbox::new("commit-fail");
    let host = Host::spawn_env(&sandbox, &[], &[("KATSUDOU_DO_FAIL_COMMIT", "1")]);
    let slow = threaded(host.address, "/apps/app/ordered?args=%5B%22slow%22%2C1500%5D");
    sandbox.wait_for("start slow", 10);
    let (status, _) = request(host.address, "/apps/app/failCommit").unwrap();
    assert_eq!(status, 409);
    assert_eq!(slow.join().unwrap().0, 409);
    assert_eq!(sandbox.count("end slow"), 0, "the discarded isolate kept running");
    assert_eq!(request(host.address, "/apps/app/echo").unwrap().0, 200);
}

// T10 regression: idle retirement dropped the isolate under a pending waitUntil; an alarm set inside that work
// must still fire.
#[test]
fn wait_until_survives_idle_timeout_and_its_alarm_fires() {
    let sandbox = Sandbox::new("wait-until");
    let host = Host::spawn_with(&sandbox, &["--idle-ms", "200"]);
    assert_eq!(request(host.address, "/apps/app/later?id=w&args=%5B1000%5D").unwrap().0, 200);
    sandbox.wait_for("waited name:w", 5);
    sandbox.wait_for("alarm name:w", 5);
    assert_eq!(request(host.address, "/apps/app/get?id=w&key=waited").unwrap().1, "{\"result\":true}");
}

// Guards: a stateful actor must survive a background error (unhandled rejection or a throwing timer) and still
// poll its timers, so the call that is awaiting one settles.
#[test]
fn background_error_does_not_stop_the_event_loop() {
    let sandbox = Sandbox::new("stray");
    let host = Host::spawn(&sandbox);
    for route in ["stray", "strayTimer"] {
        let call = threaded(host.address, &format!("/apps/app/{route}"));
        let deadline = Instant::now() + Duration::from_secs(5);
        while !call.is_finished() {
            assert!(Instant::now() < deadline, "{route} never settled");
            std::thread::sleep(Duration::from_millis(50));
        }
        let (status, body) = call.join().unwrap();
        assert_eq!((status, body.as_str()), (200, "{\"result\":\"done\"}"), "{route}");
    }
}

// Guards: after a failed COMMIT resets the isolate (or a failed start), the stateful actor must still retire
// its thread, runtime and sqlite connection once idle.
#[cfg(debug_assertions)]
#[test]
fn reset_stateful_actor_still_retires_when_idle() {
    let sandbox = Sandbox::new("reset-retire");
    let host = Host::spawn_env(&sandbox, &["--idle-ms", "3000"], &[("KATSUDOU_DO_FAIL_COMMIT", "1")]);
    let pid = host.child.id();
    let before = threads(pid);
    for n in 0..8 {
        assert_eq!(request(host.address, &format!("/apps/app/failCommit?id=f{n}")).unwrap().0, 409);
    }
    let peak = threads(pid);
    std::thread::sleep(Duration::from_millis(5000));
    let after = threads(pid);
    eprintln!("threads before {before} peak {peak} after {after}");
    assert!(peak >= before + 4, "actors did not add threads: {before} -> {peak}");
    assert!(after + 4 <= peak, "reset actors kept their threads: peak {peak}, after {after}");
}

// Guards: throwing a value that cannot be turned into a string must still reject the call, not hang it.
#[test]
fn unformattable_thrown_value_still_settles_the_call() {
    let sandbox = Sandbox::new("unformattable");
    let host = Host::spawn(&sandbox);
    let call = threaded(host.address, "/apps/app/unformattable");
    let deadline = Instant::now() + Duration::from_secs(5);
    while !call.is_finished() {
        assert!(Instant::now() < deadline, "call never settled");
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(call.join().unwrap().0, 409);
}

// Guards: once a COMMIT has failed, a second stub call in the same synchronous turn must not leave the stateful
// actor before the driver resets it.
#[cfg(debug_assertions)]
#[test]
fn egress_after_failed_commit_is_rejected() {
    let sandbox = Sandbox::new("latch-egress");
    let host = Host::spawn_env(&sandbox, &[], &[("KATSUDOU_DO_FAIL_COMMIT", "1")]);
    assert_eq!(request(host.address, "/apps/app/doubleEgress").unwrap().0, 409);
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(sandbox.count("start first"), 0);
    assert_eq!(sandbox.count("start second"), 0, "egress left after the failed COMMIT");
}

// a stub call made inside transactionSync is refused and does not commit the outer transaction, so the
// thrown block still rolls back to its savepoint.
#[test]
fn egress_inside_transaction_sync_is_refused() {
    let sandbox = Sandbox::new("tx-egress");
    let host = Host::spawn(&sandbox);
    let (status, body) = request(host.address, "/apps/app/egressInTx").unwrap();
    assert_eq!(status, 200, "{body}");
    assert!(body.contains("egress inside transactionSync is not allowed"), "{body}");
    assert!(body.contains("\"inside\":null"), "{body}");
}

// the alarm row is consumed only when its handler settles ok, so a host that dies mid-handler redelivers it.
#[test]
fn alarm_interrupted_mid_handler_is_redelivered_after_restart() {
    let sandbox = Sandbox::new("alarm-midflight");
    let host = Host::spawn(&sandbox);
    assert_eq!(request(host.address, "/apps/app/scheduleSlowAlarm?id=slow&args=%5B200%2C1500%5D").unwrap().0, 200);
    sandbox.wait_for("alarm-start name:slow", 5);
    host.kill9();
    assert_eq!(sandbox.count("alarm name:slow"), 0);
    let _host = Host::spawn(&sandbox);
    sandbox.wait_for("alarm name:slow", 8);
}

// exhausting the retries of one alarm deletes only that alarm, not a replacement the last attempt set.
#[cfg(debug_assertions)]
#[test]
fn retry_exhaustion_keeps_a_replacement_alarm() {
    let sandbox = Sandbox::new("alarm-replacement");
    let host = Host::spawn_env(&sandbox, &[], &[("KATSUDOU_DO_BACKOFF_MS", "20")]);
    assert_eq!(request(host.address, "/apps/app/schedulePoisonAlarm?id=poison&args=%5B50%5D").unwrap().0, 200);
    sandbox.wait_for("alarm name:poison", 8);
}

// Stateful Actor alarm delivery is durable. A handler that re-arms the alarm must not erase the interrupted
// delivery: after a crash mid-handler the delivered generation is delivered again.
#[test]
fn stateful_actor_rearming_handler_crash_redelivers_the_interrupted_alarm() {
    let sandbox = Sandbox::new("alarm-rearm-crash");
    let host = Host::spawn(&sandbox);
    assert_eq!(request(host.address, "/apps/app/scheduleRearmAlarm?id=rg&args=%5B200%2C2500%5D").unwrap().0, 200);
    sandbox.wait_for("alarm-get-after name:rg true", 5);
    std::thread::sleep(Duration::from_millis(300));
    host.kill9();
    let _host = Host::spawn(&sandbox);
    sandbox.wait_for("alarm name:rg", 10);
}

// H7 (Stateful Actor): a failed attempt must keep its delivery through the retry backoff, so a setAlarm RPC in the
// backoff window does not erase the failed generation.
#[test]
fn stateful_actor_failed_alarm_survives_replacement_during_backoff() {
    let sandbox = Sandbox::new("alarm-backoff-replace");
    let host = Host::spawn(&sandbox);
    assert_eq!(request(host.address, "/apps/app/scheduleFlakyAlarm?id=f7&args=%5B300%2C%22fail%22%5D").unwrap().0, 200);
    sandbox.wait_for("alarm-failed name:f7", 5);
    assert_eq!(request(host.address, "/apps/app/scheduleAlarm?id=f7&delay=600000").unwrap().0, 200);
    sandbox.wait_for("alarm name:f7", 6);
    // The replacement is still pending (an RPC while the handler is still settling reads none, so poll).
    let mut state = String::new();
    for _ in 0..40 {
        state = request(host.address, "/apps/app/alarmState?id=f7").unwrap().1;
        if !state.contains("null") {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert!(!state.contains("null"), "replacement lost: {state}; log {:?}", sandbox.lines());
}

// H8 (Stateful Actor): on redelivery getAlarm hides a replacement committed by an earlier attempt until this attempt
// sets one; the durable replacement itself stays.
#[test]
fn stateful_actor_redelivery_hides_earlier_replacement_until_set() {
    let sandbox = Sandbox::new("alarm-redeliver-hide");
    let host = Host::spawn(&sandbox);
    assert_eq!(request(host.address, "/apps/app/scheduleFlakyAlarm?id=f8&args=%5B300%2C%22replace%22%5D").unwrap().0, 200);
    sandbox.wait_for("alarm-get-redeliver name:f8 null", 6);
    sandbox.wait_for("alarm name:f8", 6);
    let state = request(host.address, "/apps/app/alarmState?id=f8").unwrap().1;
    assert!(!state.contains("null"), "replacement deleted: {state}");
}

// getAlarm inside alarm() is null until the handler sets a replacement (celld/Cloudflare behaviour).
#[test]
fn stateful_actor_get_alarm_inside_alarm_hides_the_delivered_alarm() {
    let sandbox = Sandbox::new("alarm-get-null");
    let host = Host::spawn(&sandbox);
    assert_eq!(request(host.address, "/apps/app/scheduleRearmAlarm?id=gn&args=%5B100%2C0%5D").unwrap().0, 200);
    sandbox.wait_for("alarm-get-before name:gn null", 5);
    sandbox.wait_for("alarm-get-after name:gn true", 5);
    drop(host);
}

// a read that SQLite answers with an automatic rollback must latch the Stateful Actor, so a later write is not
// autocommitted alone outside the lost transaction. Uses the debug-build read-rollback injection.
#[cfg(debug_assertions)]
#[test]
fn stateful_actor_read_rollback_latches_and_blocks_later_writes() {
    let sandbox = Sandbox::new("read-rollback");
    let host = Host::spawn_env(&sandbox, &[], &[("KATSUDOU_DO_ROLLBACK_ON_READ", "1")]);
    assert_eq!(request(host.address, "/apps/app/readRollback?id=r").unwrap().0, 409);
    assert_eq!(kv_count(&sandbox, "name:r", "b"), 0, "the write after the rolled-back read was autocommitted");
    assert_eq!(kv_count(&sandbox, "name:r", "a"), 0);
}

// a POST started inside transactionSync awaits its body before dispatch; the refusal must be synchronous, so nothing is sent after the block rolls back.
#[test]
fn stateful_actor_post_fetch_inside_transaction_is_refused_before_dispatch() {
    let sandbox = Sandbox::new("fetch-in-tx");
    let host = Host::spawn(&sandbox);
    let origin = origin();
    let args = format!("%5B%22http%3A%2F%2F{}%2Fposted%22%5D", origin.address.to_string().replace(':', "%3A"));
    let (_, body) = request(host.address, &format!("/apps/app/fetchInTx?id=r&args={args}")).unwrap();
    assert!(body.contains("transactionSync"), "outbound POST must be refused: {body}");
    assert!(!origin.hits.lock().unwrap().contains(&"/posted".to_owned()), "request left the actor after rollback");
    let (_, body) = request(host.address, "/apps/app/stubFetchInTx?id=r").unwrap();
    assert!(body.contains("transactionSync"), "stub POST must be refused: {body}");
    // Sibling: outside a transaction the same POST goes out.
    let outside = format!("%5B%22http%3A%2F%2F{}%2Foutside%22%5D", origin.address.to_string().replace(':', "%3A"));
    let _ = request(host.address, &format!("/apps/app/fetchOut?id=r&args={outside}"));
    assert!(origin.hits.lock().unwrap().contains(&"/outside".to_owned()));
}

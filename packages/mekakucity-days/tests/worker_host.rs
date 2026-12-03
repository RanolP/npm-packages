mod common;

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

struct Reply {
    status: u16,
    headers: String,
    body: String,
}

struct Worker {
    child: Child,
    address: SocketAddr,
}

impl Worker {
    fn spawn(extra: &[&str]) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/worker");
        let child = Command::new(env!("CARGO_BIN_EXE_katsudou"))
            .args(["--listen", &address.to_string(), "--worker"])
            .arg(format!("app={}", dir.display()))
            .args(extra)
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("start katsudou with only --worker");
        let mut worker = Self { child, address };
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if let Ok(reply) = request(address, "GET", "/apps/app/url", "") {
                if reply.status == 200 {
                    return worker;
                }
            }
            if let Some(status) = worker.child.try_wait().unwrap() {
                panic!("katsudou exited during startup with {status}");
            }
            assert!(Instant::now() < deadline, "worker never became ready");
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    fn get(&self, path: &str) -> Reply {
        request(self.address, "GET", path, "").unwrap()
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn request(address: SocketAddr, method: &str, path: &str, body: &str) -> std::io::Result<Reply> {
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(2))?;
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    write!(
        stream,
        "{method} {path} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    )?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw)?;
    let text = String::from_utf8_lossy(&raw).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status = head.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    Ok(Reply { status, headers: head.to_ascii_lowercase(), body: body.to_owned() })
}

// Regression: katsudou must start with only --worker (no --app, no --data-dir) and hand the original URL to fetch unchanged.
#[test]
fn worker_starts_without_app_and_receives_the_original_url() {
    let worker = Worker::spawn(&[]);
    let reply = worker.get("/apps/app/url?x=1&y=two");
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body, format!("http://{}/apps/app/url?x=1&y=two", worker.address));
}

// Regression: a request body must survive Request -> text() -> Response -> bytes, with status, headers and method preserved.
// Regression: the router only matched /apps/{app}/{*rest}, so a page at the app root answered an empty 404 without reaching the Worker.
#[test]
fn app_root_with_and_without_slash_reaches_the_worker() {
    let worker = Worker::spawn(&[]);
    for path in ["/apps/app", "/apps/app/"] {
        let reply = worker.get(path);
        assert_eq!(reply.status, 200, "{path}");
        assert_eq!(reply.body, format!("http://{}{path}", worker.address));
    }
}

#[test]
fn request_body_round_trips_through_request_and_response() {
    let worker = Worker::spawn(&[]);
    let reply = request(worker.address, "POST", "/apps/app/echo", "round trip ok").unwrap();
    assert_eq!(reply.status, 201);
    assert_eq!(reply.body, "ROUND TRIP OK");
    assert!(reply.headers.contains("x-method: post"), "{}", reply.headers);
}

// Regression: env merges wrangler vars (JSONC comment-like text in strings kept), .dev.vars over vars, --var over both;
// the cloudflare:workers env export must see the same values.
#[test]
fn env_merges_wrangler_dev_vars_and_cli_vars() {
    let worker = Worker::spawn(&[]);
    let reply = worker.get("/apps/app/env");
    let json: serde_json::Value = serde_json::from_str(&reply.body).unwrap();
    assert_eq!(json["greeting"], "overridden-by-dev-vars");
    assert_eq!(json["secret"], "from-dev-vars");
    assert_eq!(json["viaModule"], "overridden-by-dev-vars");
    assert_eq!(json["number"], "3");
    drop(worker);
    let worker = Worker::spawn(&["--var", "app:GREETING=from-cli"]);
    let json: serde_json::Value = serde_json::from_str(&worker.get("/apps/app/env").body).unwrap();
    assert_eq!(json["greeting"], "from-cli");
}

// Regression: ASSETS.fetch serves the file with its extension kept (html_handling none), a Content-Type from the extension, and 404 when missing.
#[test]
fn assets_binding_serves_files_by_extension_and_404s_missing() {
    let worker = Worker::spawn(&[]);
    let text = worker.get("/apps/app/assets/hello.txt");
    assert_eq!(text.status, 200);
    assert_eq!(text.body, "hello asset\n");
    assert!(text.headers.contains("content-type: text/plain"), "{}", text.headers);
    let page = worker.get("/apps/app/assets/page.html");
    assert!(page.headers.contains("content-type: text/html"), "{}", page.headers);
    assert_eq!(worker.get("/apps/app/assets/page").status, 404);
    assert_eq!(worker.get("/apps/app/assets/missing.txt").status, 404);
}

// Regression: ctx.waitUntil work (a real-time timer) keeps running on the event loop after the response was sent.
#[test]
fn wait_until_runs_after_the_response() {
    // The heap of the request is gone by the time anyone could read its state, so the deferred work reports to a sink.
    let sink = TcpListener::bind("127.0.0.1:0").unwrap();
    let var = format!("app:SINK=http://{}", sink.local_addr().unwrap());
    let worker = Worker::spawn(&["--var", &var]);
    assert_eq!(worker.get("/apps/app/defer").status, 202);
    sink.set_nonblocking(true).unwrap();
    let early = sink.accept().is_ok();
    assert!(!early, "the deferred work ran before the response was sent back");
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut line = String::new();
    loop {
        if let Ok((mut socket, _)) = sink.accept() {
            socket.set_nonblocking(false).unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut buffer = [0u8; 512];
            let n = socket.read(&mut buffer).unwrap_or(0);
            line = String::from_utf8_lossy(&buffer[..n]).to_string();
            let _ = socket.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
            break;
        }
        assert!(Instant::now() < deadline, "deferred work never reached the sink");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(line.starts_with("GET /done"), "{line}");
}

// Regression: V8 aborts the whole process (handle not serialized: <Foreign>) when a heap that still holds a cppgc object, here a
// top-level createHash(), is snapshotted. The snapshot holds only the bootstrap, so such a bundle is served from it and the
// module is evaluated per invocation.
#[test]
fn bundle_with_top_level_cppgc_object_serves_because_the_snapshot_holds_only_the_bootstrap() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/worker-unserializable");
    let data = std::env::temp_dir().join(format!("katsudou-unserializable-{}", std::process::id()));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    drop(listener);
    let mut child = Command::new(env!("CARGO_BIN_EXE_katsudou"))
        .args(["--listen", &address.to_string(), "--data-dir"])
        .arg(&data)
        .arg("--worker")
        .arg(format!("app={}", dir.display()))
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut answered = 0;
    while answered < 2 {
        assert!(Instant::now() < deadline, "the worker never answered twice");
        if let Ok(reply) = request(address, "GET", "/apps/app/hash", "") {
            assert_eq!(reply.status, 200);
            assert_eq!(reply.body, "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb");
            answered += 1;
        } else {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    assert!(child.try_wait().unwrap().is_none(), "the server died");
    let _ = child.kill();
    let mut log = String::new();
    child.stderr.take().unwrap().read_to_string(&mut log).unwrap();
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(&data);
    assert!(!log.contains("snapshot unavailable"), "the bootstrap snapshot is independent of the bundle: {log}");
}

/// Starts the host on one fixture under fixtures/ with its own data dir; the child's stderr is piped.
fn start_fixture(name: &str) -> (Child, SocketAddr, PathBuf) {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures").join(name);
    let data = std::env::temp_dir().join(format!("katsudou-{name}-{}", std::process::id()));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    drop(listener);
    let child = Command::new(env!("CARGO_BIN_EXE_katsudou"))
        .args(["--listen", &address.to_string(), "--data-dir"])
        .arg(&data)
        .arg("--worker")
        .arg(format!("app={}", dir.display()))
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    (child, address, data)
}

fn get_until_ok(address: SocketAddr, path: &str) -> Reply {
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        if let Ok(reply) = request(address, "GET", path, "") {
            if reply.status == 200 {
                return reply;
            }
        }
        assert!(Instant::now() < deadline, "{path} never answered 200");
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn stop(mut child: Child, data: &PathBuf) -> String {
    let _ = child.kill();
    let mut log = String::new();
    child.stderr.take().unwrap().read_to_string(&mut log).unwrap();
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(data);
    log
}

fn stamps(name: &str) -> (Vec<String>, String) {
    let (child, address, data) = start_fixture(name);
    let first = get_until_ok(address, "/apps/app/stamp").body;
    std::thread::sleep(Duration::from_millis(30));
    let second = get_until_ok(address, "/apps/app/stamp").body;
    (vec![first, second], stop(child, &data))
}

// Regression: a module-level Date.now() / crypto.randomUUID() is evaluated again by every invocation, as in a fresh node process.
// The snapshot used to bake the builder's values into every restored heap.
#[test]
fn module_level_clock_and_random_differ_per_invocation_on_the_snapshot_path() {
    let (replies, log) = stamps("worker-stamp");
    assert!(!log.contains("snapshot unavailable"), "this bundle must take the snapshot path: {log}");
    assert_ne!(replies[0], replies[1], "both invocations saw the same module-level values");
    let a: serde_json::Value = serde_json::from_str(&replies[0]).unwrap();
    let b: serde_json::Value = serde_json::from_str(&replies[1]).unwrap();
    for key in ["startedAt", "id", "topRandom", "handlerRandom", "origin"] {
        assert_ne!(a[key], b[key], "{key} is the same in two invocations: {a} {b}");
    }
    // performance.now() restarts from the heap's own origin, so it stays small instead of carrying the builder's age.
    for v in [&a, &b] {
        assert!(v["topPerf"].as_f64().unwrap() < 2000.0, "{v}");
        assert!(v["handlerPerf"].as_f64().unwrap() < 2000.0, "{v}");
        // hrtime restarts from zero in every heap (a baked value would be the snapshot builder's, far larger).
        for key in ["topHr", "handlerHr"] {
            assert_eq!(v[key][0].as_u64(), Some(0), "{key} is not heap-relative: {v}");
        }
    }
}

// Regression: a snapshot build that never finishes holds no lock and no bundle for longer than the deadline. The child is
// killed at the deadline, the reason is logged once, both bundles are then served cold, and no later request waits again.
#[test]
fn slow_snapshot_build_is_killed_at_the_deadline_and_blocks_nobody_after_it() {
    let (mut child, address, data) = {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/worker-stamp");
        let data = std::env::temp_dir().join(format!("katsudou-slow-{}", std::process::id()));
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let child = Command::new(env!("CARGO_BIN_EXE_katsudou"))
            .args(["--listen", &address.to_string(), "--data-dir"])
            .arg(&data)
            .arg("--worker")
            .arg(format!("app={}", dir.display()))
            .arg("--worker")
            .arg(format!("other={}", PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/worker").display()))
            .env("KATSUDOU_SNAPSHOT_DELAY_MS", "60000")
            .env("KATSUDOU_SNAPSHOT_DEADLINE_MS", "2500")
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        (child, address, data)
    };
    let started = Instant::now();
    get_until_ok(address, "/apps/app/stamp");
    get_until_ok(address, "/apps/other/url");
    let served = started.elapsed();
    assert!(served < Duration::from_millis(9000), "requests waited past the deadline for the snapshot build: {served:?}");
    let again = Instant::now();
    assert_eq!(get_until_ok(address, "/apps/other/url").status, 200);
    assert_eq!(get_until_ok(address, "/apps/app/stamp").status, 200);
    assert!(again.elapsed() < Duration::from_millis(2000), "a later request waited for another build: {:?}", again.elapsed());
    let _ = child.try_wait();
    let log = stop(child, &data);
    assert_eq!(log.matches("snapshot unavailable").count(), 1, "{log}");
    assert!(log.contains("timed out after 2500 ms") && log.contains("was killed"), "{log}");
}

// Control: the cold path (a bundle V8 cannot snapshot before the fix) already evaluates the module per invocation.
#[test]
fn module_level_clock_and_random_differ_per_invocation_on_the_cold_path() {
    let (replies, _log) = stamps("worker-stamp-cold");
    assert_ne!(replies[0], replies[1]);
}

// Stress: V8 aborts a process that restores a snapshot into a read-only heap it does not match. 50 concurrent fresh heaps from
// two client threads across two bundles must all be served by one process.
#[test]
fn fifty_concurrent_fresh_heaps_across_two_threads_do_not_abort() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures");
    let data = std::env::temp_dir().join(format!("katsudou-stress-{}", std::process::id()));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    drop(listener);
    let mut child = Command::new(env!("CARGO_BIN_EXE_katsudou"))
        .args(["--listen", &address.to_string(), "--data-dir"])
        .arg(&data)
        .arg("--worker")
        .arg(format!("app={}", dir.join("worker-stamp").display()))
        .arg("--worker")
        .arg(format!("other={}", dir.join("worker").display()))
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    get_until_ok(address, "/apps/app/stamp");
    let threads: Vec<_> = ["/apps/app/stamp", "/apps/other/url"]
        .into_iter()
        .map(|path| std::thread::spawn(move || {
            let inner: Vec<_> = (0..25).map(|_| std::thread::spawn(move || get_until_ok(address, path).status)).collect();
            inner.into_iter().map(|t| t.join().unwrap()).collect::<Vec<_>>()
        }))
        .collect();
    for t in threads {
        assert!(t.join().unwrap().iter().all(|s| *s == 200));
    }
    assert!(child.try_wait().unwrap().is_none(), "katsudou aborted under concurrent fresh heaps");
    let log = stop(child, &data);
    assert!(!log.contains("snapshot unavailable"), "{log}");
}

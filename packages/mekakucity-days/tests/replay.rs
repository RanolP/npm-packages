//! End-to-end checks: a killed katsudou resumes the interrupted action from its journal.
//! Run with `pnpm run e2e`; each check prints expected vs actual.
mod common;

use common::{Server, check, default_bundle, request_with};
use serde_json::Value;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const REPLAYER: &str = "/apps/demo/_actors/Replayer";

struct Hit {
    path: String,
    headers: HashMap<String, String>,
    body: String,
}

/// The external service the actions call; it counts every request it receives.
struct TestServer {
    port: u16,
    hits: Arc<Mutex<Vec<Hit>>>,
    delay_a: Arc<AtomicU64>,
    delay_b: Arc<AtomicU64>,
}

impl TestServer {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind test server");
        let port = listener.local_addr().expect("test server address").port();
        let server = Self {
            port,
            hits: Arc::default(),
            delay_a: Arc::new(AtomicU64::new(300)),
            delay_b: Arc::new(AtomicU64::new(50)),
        };
        let (hits, delay_a, delay_b) = (server.hits.clone(), server.delay_a.clone(), server.delay_b.clone());
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let (hits, delay_a, delay_b) = (hits.clone(), delay_a.clone(), delay_b.clone());
                thread::spawn(move || serve_one(stream, hits, delay_a, delay_b));
            }
        });
        server
    }

    fn base(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    fn args(&self) -> String {
        format!(r#"["{}"]"#, self.base())
    }

    fn count(&self, path: &str) -> usize {
        self.hits.lock().unwrap().iter().filter(|hit| hit.path == path).count()
    }

    fn bodies(&self, path: &str) -> Vec<String> {
        self.hits.lock().unwrap().iter().filter(|hit| hit.path == path).map(|hit| hit.body.clone()).collect()
    }

    fn keys(&self, path: &str) -> Vec<Option<String>> {
        self.hits
            .lock()
            .unwrap()
            .iter()
            .filter(|hit| hit.path == path)
            .map(|hit| hit.headers.get("idempotency-key").cloned())
            .collect()
    }
}

fn serve_one(
    mut stream: std::net::TcpStream,
    hits: Arc<Mutex<Vec<Hit>>>,
    delay_a: Arc<AtomicU64>,
    delay_b: Arc<AtomicU64>,
) {
    let mut reader = BufReader::new(stream.try_clone().expect("clone stream"));
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }
    let path = request_line.split_whitespace().nth(1).unwrap_or("/").to_owned();
    let mut headers = HashMap::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_owned());
        }
    }
    let length: usize = headers.get("content-length").and_then(|value| value.parse().ok()).unwrap_or(0);
    let mut body = vec![0u8; length];
    let _ = reader.read_exact(&mut body);
    let earlier_holds = {
        let mut hits = hits.lock().unwrap();
        let earlier = hits.iter().filter(|hit| hit.path == "/hold").count();
        hits.push(Hit { path: path.clone(), headers, body: String::from_utf8_lossy(&body).into_owned() });
        earlier
    };
    let reply = match path.as_str() {
        // Only the first /hold is held, so a resent request completes.
        "/hold" if earlier_holds == 0 => {
            thread::sleep(Duration::from_secs(20));
            return;
        }
        "/hold" => "released".to_owned(),
        "/race/a" => {
            thread::sleep(Duration::from_millis(delay_a.load(Ordering::Relaxed)));
            "a".to_owned()
        }
        "/race/b" => {
            thread::sleep(Duration::from_millis(delay_b.load(Ordering::Relaxed)));
            "b".to_owned()
        }
        _ => "ok".to_owned(),
    };
    let _ = write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
        reply.len()
    );
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("katsudou-replay-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

fn wait_until(what: &str, seconds: u64, mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(seconds);
    while !condition() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        thread::sleep(Duration::from_millis(25));
    }
}

/// Fires an action request that the test will outlive; the connection dies with the server.
fn start_action(server: &Server, action: &str, body: &str, key: &str) {
    let (address, path, body, key) = (server.address, format!("{REPLAYER}/r1/{action}"), body.to_owned(), key.to_owned());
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
    wait_until("the invocation to leave pending", 20, || {
        last = invocation(server, key);
        last["status"] != "pending"
    });
    last
}

fn actor_version(server: &Server) -> String {
    let live: Value = serde_json::from_str(&server.get("/_debug/actors").body).unwrap();
    live.as_array()
        .and_then(|actors| actors.iter().find(|actor| actor["id"] == "r1"))
        .map_or("not live".to_owned(), |actor| actor["version"].to_string())
}

/// Loads the actor with a read-only action, then reports its stored version.
fn stored_version(server: &Server) -> String {
    server.post_with(&format!("{REPLAYER}/r1/peek"), "[]", &[]);
    actor_version(server)
}

#[test]
fn a_resumes_with_the_same_clock_random_and_fetch_and_resends_nothing() {
    let data = temp_dir("a");
    let external = TestServer::start();
    let mut server = Server::spawn_with(&data, &[]);
    start_action(&server, "record", &external.args(), "k-a");
    wait_until("the POST to arrive", 10, || external.count("/post") == 1);
    thread::sleep(Duration::from_millis(400));
    server.kill();

    let server = Server::spawn_with(&data, &[]);
    let done = finished(&server, "k-a");
    check("a) invocation status", "completed", done["status"].as_str().unwrap());
    check("a) recovery count", "1", &done["recoveryCount"].to_string());
    let stored = &done["response"]["body"];
    let sent: Value = serde_json::from_str(&external.bodies("/post")[0]).unwrap();
    check("a) stored t == received t", &sent["t"].as_f64().unwrap().to_string(), &stored["t"].as_f64().unwrap().to_string());
    check("a) stored random == received", &sent["r"].as_f64().unwrap().to_string(), &stored["r"].as_f64().unwrap().to_string());
    check("a) stored bytes == received", &sent["b"].to_string(), &stored["b"].to_string());
    check("a) server hits", "1", &external.count("/post").to_string());
    check("a) actor version advanced by exactly 1", "1", &actor_version(&server));
    check("h) completed invocation keeps no seed", "false", &done["hasSeed"].to_string());
    let _ = std::fs::remove_dir_all(data);
}

// Regression caught: a randomUUID() cached or batched across calls, so a replayed call returned a UUID other than the
// one it saw live (a first call's batch leaking into the second call after a restart).
#[test]
fn j_random_uuid_replays_the_uuid_the_killed_call_saw_live() {
    let data = temp_dir("j");
    let external = TestServer::start();
    let mut server = Server::spawn_with(&data, &[]);
    let first = server.post_with(&format!("{REPLAYER}/r1/uuid"), "[]", &[]);
    start_action(&server, "uuidThenNap", &external.args(), "k-j");
    wait_until("the live uuid to be posted", 10, || external.count("/post") == 1);
    thread::sleep(Duration::from_millis(400));
    let live = external.bodies("/post")[0].clone();
    server.kill();

    let server = Server::spawn_with(&data, &[]);
    let done = finished(&server, "k-j");
    check("j) status", "completed", done["status"].as_str().unwrap());
    check("j) replayed uuid == the uuid seen live", &live, done["response"]["body"].as_str().unwrap());
    check("j) the two calls drew different uuids", "true", &(first.body.trim_matches('"') != live).to_string());
    let _ = std::fs::remove_dir_all(data);
}

#[test]
fn b_non_idempotent_fetch_is_not_resent_and_retry_runs_fresh() {
    let data = temp_dir("b");
    let external = TestServer::start();
    let mut server = Server::spawn_with(&data, &[]);
    server.post_with(&format!("{REPLAYER}/r1/nap"), "[10]", &[]);
    start_action(&server, "hold", &external.args(), "k-b");
    wait_until("the /hold request to arrive", 10, || external.count("/hold") == 1);
    server.kill();

    let server = Server::spawn_with(&data, &[]);
    let done = finished(&server, "k-b");
    check("b) status", "failed", done["status"].as_str().unwrap());
    let reason = done["failureReason"].as_str().unwrap();
    check(
        "b) failure reason",
        "interrupted non-idempotent op fetch at seq",
        reason.trim_end_matches(|c: char| c.is_ascii_digit()).trim_end(),
    );
    check("b) server hits", "1", &external.count("/hold").to_string());
    check("b) actor version unchanged (1 from the baseline nap)", "1", &stored_version(&server));
    let id = done["id"].as_str().unwrap();
    let retried = server.post_with(&format!("/_katsudou/invocations/{id}/retry"), "", &[]);
    check("b) retry status", "200", &retried.status.to_string());
    check("b) retry body", "\"released\"", &retried.body);
    check("b) retry is a new invocation", "true", &(retried.header("katsudou-invocation").as_deref() != Some(id)).to_string());
    check("b) server hits after retry", "2", &external.count("/hold").to_string());
    check("b) actor version after retry", "2", &stored_version(&server));
    let _ = std::fs::remove_dir_all(data);
}

#[test]
fn c_idempotency_keyed_fetch_is_resent_with_the_same_key() {
    let data = temp_dir("c");
    let external = TestServer::start();
    let mut server = Server::spawn_with(&data, &[]);
    let args = format!(r#"["{}","fetch-key-1"]"#, external.base());
    start_action(&server, "hold", &args, "k-c");
    wait_until("the /hold request to arrive", 10, || external.count("/hold") == 1);
    server.kill();

    let server = Server::spawn_with(&data, &[]);
    let done = finished(&server, "k-c");
    check("c) status", "completed", done["status"].as_str().unwrap());
    check("c) server hits", "2", &external.count("/hold").to_string());
    check(
        "c) both requests carried the same Idempotency-Key",
        r#"[Some("fetch-key-1"), Some("fetch-key-1")]"#,
        &format!("{:?}", external.keys("/hold")),
    );
    let _ = std::fs::remove_dir_all(data);
}

#[test]
fn d_concurrent_completions_replay_in_recorded_order() {
    let data = temp_dir("d");
    let external = TestServer::start();
    let mut server = Server::spawn_with(&data, &[]);
    start_action(&server, "race", &external.args(), "k-d");
    wait_until("both race requests", 10, || external.count("/race/a") == 1 && external.count("/race/b") == 1);
    thread::sleep(Duration::from_millis(600));
    server.kill();

    external.delay_a.store(50, Ordering::Relaxed);
    external.delay_b.store(300, Ordering::Relaxed);
    let server = Server::spawn_with(&data, &[]);
    let done = finished(&server, "k-d");
    check("d) status", "completed", done["status"].as_str().unwrap());
    check("d) completion order", r#"["b","a"]"#, &done["response"]["body"].to_string());
    check("d) no request was resent", "2", &(external.count("/race/a") + external.count("/race/b")).to_string());
    let _ = std::fs::remove_dir_all(data);
}

#[test]
fn e_changed_bundle_fails_before_replay() {
    let data = temp_dir("e");
    let mut server = Server::spawn_with(&data, &[]);
    start_action(&server, "nap", "[30000]", "k-e");
    invocation(&server, "k-e");
    server.kill();

    let variant = data.join("variant.iife.js");
    let mut bundle = std::fs::read_to_string(default_bundle()).unwrap();
    bundle.push_str("\n// variant\n");
    std::fs::write(&variant, bundle).unwrap();
    let server = Server::spawn_bundle(&data, &[], &variant as &Path);
    let done = finished(&server, "k-e");
    check("e) status", "failed", done["status"].as_str().unwrap());
    check("e) failure reason", "bundle digest mismatch", done["failureReason"].as_str().unwrap());
    let _ = std::fs::remove_dir_all(data);
}

#[test]
fn f_repeated_idempotency_key_returns_the_stored_response() {
    let data = temp_dir("f");
    let server = Server::spawn_with(&data, &[]);
    let first = server.post_with(&format!("{REPLAYER}/r1/nap"), "[50]", &[("Idempotency-Key", "k-f")]);
    let second = server.post_with(&format!("{REPLAYER}/r1/nap"), "[50]", &[("Idempotency-Key", "k-f")]);
    check("f) first body", "1", &first.body);
    check("f) second body", "1", &second.body);
    check(
        "f) same katsudou-invocation",
        &first.header("katsudou-invocation").unwrap(),
        &second.header("katsudou-invocation").unwrap(),
    );
    check("f) actor version moved once", "1", &actor_version(&server));
    let _ = std::fs::remove_dir_all(data);
}

#[test]
fn g_crash_recovery_limit_after_three_resumes() {
    let data = temp_dir("g");
    let mut server = Server::spawn_with(&data, &[]);
    start_action(&server, "nap", "[30000]", "k-g");
    invocation(&server, "k-g");
    server.kill();
    for resume in 1..=3 {
        let restarted = Server::spawn_with(&data, &[]);
        let seen = invocation(&restarted, "k-g");
        check(&format!("g) resume {resume} recovery count"), &resume.to_string(), &seen["recoveryCount"].to_string());
        check(&format!("g) resume {resume} still pending"), "pending", seen["status"].as_str().unwrap());
        server = restarted;
        server.kill();
    }
    let server = Server::spawn_with(&data, &[]);
    let done = finished(&server, "k-g");
    check("g) status after the 4th kill", "failed", done["status"].as_str().unwrap());
    check("g) failure reason", "crash recovery limit", done["failureReason"].as_str().unwrap());
    let _ = std::fs::remove_dir_all(data);
}

#[test]
fn i_thousand_clock_reads_and_one_fetch_cost_three_fsyncs() {
    let data = temp_dir("i");
    let external = TestServer::start();
    let server = Server::spawn_with(&data, &[]);
    let commits = |server: &Server| -> u64 {
        let stats: Value = serde_json::from_str(&server.get("/_debug/stats").body).unwrap();
        stats["durableCommits"].as_u64().unwrap()
    };
    let before = commits(&server);
    let started = Instant::now();
    let response = server.post_with(&format!("{REPLAYER}/r1/many"), &external.args(), &[]);
    let elapsed = started.elapsed();
    check("i) status", "200", &response.status.to_string());
    check("i) durable commits (fetch intent, fetch result, final flush)", "3", &(commits(&server) - before).to_string());
    println!("     i) wall time for 1000 Date.now() + 1 fetch: {elapsed:?}");
    let _ = std::fs::remove_dir_all(data);
}

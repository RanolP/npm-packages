mod common;

use common::{HttpResponse, Server, request_with};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::time::{Duration, Instant};

struct Fixture {
    server: Server,
    data: PathBuf,
    bundle: PathBuf,
}

impl Fixture {
    fn new(name: &str, worker: bool) -> Self {
        let data =
            std::env::temp_dir().join(format!("katsudou-actors-{name}-{}", std::process::id()));
        let bundle =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/actors/dist/actors.js");
        let worker_dir = data.join("worker");
        let server = if worker {
            std::fs::create_dir_all(&worker_dir).unwrap();
            std::fs::copy(&bundle, worker_dir.join("index.js")).unwrap();
            Server::spawn_bundle(
                &data,
                &["--worker", &format!("demo={}", worker_dir.display())],
                &bundle,
            )
        } else {
            Server::spawn_bundle(&data, &[], &bundle)
        };
        Self {
            server,
            data,
            bundle,
        }
    }

    fn call(&self, actor_type: &str, id: &str, action: &str, args: Value) -> Value {
        let response = self.server.post_body(
            &format!("/apps/demo/_actors/{actor_type}/{id}/{action}"),
            &args.to_string(),
        );
        assert_eq!(response.status, 200, "{}", response.body);
        serde_json::from_str(&response.body).unwrap()
    }

    fn setup(&self, id: &str, key: &str) -> Value {
        self.call("Room", id, "setup", json!([key]))
    }

    fn wait_total(&self, id: &str, expected: i64) {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let actual = self.call("Ledger", id, "read", json!([]));
            if actual == json!(expected) {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "ledger stayed at {actual}, expected {expected}"
            );
            std::thread::sleep(Duration::from_millis(25));
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.kill();
        let _ = std::fs::remove_dir_all(&self.data);
    }
}

// Regression: a reused heap leaks module globals even though only actor state should persist.
#[test]
fn fresh_heap() {
    let fixture = Fixture::new("fresh", false);
    assert_eq!(
        fixture.call("Room", "a", "tick", json!([])),
        json!({"count":1,"calls":1})
    );
    assert_eq!(
        fixture.call("Room", "a", "tick", json!([])),
        json!({"count":2,"calls":1})
    );
    assert_eq!(
        fixture.call("Room", "b", "tick", json!([])),
        json!({"count":1,"calls":1})
    );
}

// Regression: named spawn must create a fresh identity, rebind its key, and isolate type namespaces.
#[test]
fn spawn_resolve_two_types() {
    let fixture = Fixture::new("spawn", false);
    let first = fixture.setup("root", "self");
    assert_eq!(first["ledger"], first["resolvedLedger"]);
    assert_eq!(first["room"], first["resolvedRoom"]);
    assert_eq!(first["ledger"]["type"], "Ledger");
    assert_eq!(first["room"]["type"], "Room");
    assert!(first["missing"].is_null());
    let second = fixture.setup("root", "self");
    assert_ne!(first["ledger"]["id"], second["ledger"]["id"]);
    assert_ne!(first["room"]["id"], second["room"]["id"]);
    assert_eq!(second["ledger"], second["resolvedLedger"]);
    assert_eq!(second["room"], second["resolvedRoom"]);
    assert_eq!(
        fixture.call(
            "Ledger",
            first["ledger"]["id"].as_str().unwrap(),
            "read",
            json!([])
        ),
        json!(10)
    );
    assert_eq!(
        fixture.call(
            "Room",
            second["room"]["id"].as_str().unwrap(),
            "selfCall",
            json!([])
        ),
        json!(20)
    );
}

// Regression: stored nested refs must hydrate and awaited calls must observe the preceding commit.
#[test]
fn nested_ref_action_order() {
    let fixture = Fixture::new("nested", false);
    let refs = fixture.setup("root", "nested");
    assert_eq!(
        fixture.call("Room", "root", "nested", json!([])),
        json!([12, 15, 1])
    );
    assert_eq!(
        fixture.call("Room", "root", "nested", json!([])),
        json!([17, 20, 2])
    );
    assert_eq!(
        fixture.call(
            "Ledger",
            refs["ledger"]["id"].as_str().unwrap(),
            "read",
            json!([])
        ),
        json!(20)
    );
}

// Regression: snapshots read across actors must persist their bytes for replay after recovery.
#[test]
fn actor_snapshot_reads_are_journaled() {
    let fixture = Fixture::new("journal-reads", false);
    fixture.setup("caller", "journal-reads");
    let db = rusqlite::Connection::open(fixture.data.join("intent.db")).unwrap();
    let snapshots: i64 = db.query_row(
        "SELECT COUNT(*) FROM journal WHERE op = ?1 AND length(result_blob) > ?2",
        rusqlite::params!["actor_read_result", 8],
        |row| row.get(0),
    ).unwrap();
    assert!(snapshots > 0, "actor snapshot bytes were not journaled");
}

// Regression: rollback must restore the caller's action-entry state without undoing a callee commit.
#[test]
fn caller_rollback_preserves_callee_commit() {
    let fixture = Fixture::new("rollback", false);
    let refs = fixture.setup("caller", "rollback");
    fixture.call("Room", "caller", "tick", json!([]));
    let response = fixture
        .server
        .post("/apps/demo/_actors/Room/caller/failAfterCall");
    assert_eq!(response.status, 500);
    assert!(
        response
            .body
            .contains("caller failed after callee committed"),
        "{}",
        response.body
    );
    assert_eq!(fixture.call("Room", "caller", "read", json!([])), json!(1));
    assert_eq!(
        fixture.call(
            "Ledger",
            refs["ledger"]["id"].as_str().unwrap(),
            "read",
            json!([])
        ),
        json!(17)
    );
}

// Regression: uncaught callee exceptions must carry their message through the call envelope.
#[test]
fn callee_throw_reaches_caller() {
    let fixture = Fixture::new("callee-throw", false);
    fixture.setup("caller", "callee-throw");
    assert_eq!(
        fixture.call("Room", "caller", "catchCalleeThrow", json!([])),
        json!("boom")
    );
}

// Regression: a sender that stays active past its delay must start that delay at commit.
#[test]
fn detached_delay_starts_at_sender_commit() {
    let fixture = Fixture::new("commit-delay", false);
    fixture.setup("sender", "commit-delay");
    fixture.call("Room", "sender", "send", json!([200, false, 400]));
    let db = rusqlite::Connection::open(fixture.data.join("intent.db")).unwrap();
    let delay: f64 = db.query_row(
        "SELECT d.due_ms - i.finished_ms FROM detached d JOIN invocations i ON i.id = d.sender_invocation WHERE d.after_ms = ?1",
        [200],
        |row| row.get(0),
    ).unwrap();
    assert!(delay >= 200.0, "delay from sender commit was {delay} ms");
}

// Regression: detached work must wait for sender commit, discard on failure, and survive host restart.
#[test]
fn detached_delivery_and_restart() {
    let mut fixture = Fixture::new("detached", false);
    let refs = fixture.setup("sender", "detached");
    let ledger = refs["ledger"]["id"].as_str().unwrap();
    assert_eq!(fixture.call("Room", "sender", "send", json!([0])), json!(1));
    fixture.wait_total(ledger, 1);
    let response = fixture
        .server
        .post_body("/apps/demo/_actors/Room/sender/send", "[0,true]");
    assert_eq!(response.status, 500);
    assert_eq!(fixture.call("Room", "sender", "read", json!([])), json!(1));
    assert_eq!(
        fixture.call("Room", "sender", "send", json!([3000])),
        json!(2)
    );
    fixture.server.kill();
    fixture.server = Server::spawn_bundle(&fixture.data, &[], &fixture.bundle);
    fixture.wait_total(ledger, 2);
}

// Regression: overlapping requests to one actor must execute in arrival order rather than finish order.
#[test]
fn per_actor_fifo() {
    use std::io::{Read, Write};
    use std::net::{Shutdown, TcpListener, TcpStream};
    let fixture = Fixture::new("fifo", false);
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let address = fixture.server.address;
    let sink = format!("http://{}", listener.local_addr().unwrap());
    let first = std::thread::spawn(move || {
        request_with(
            address,
            "POST",
            "/apps/demo/_actors/Ledger/fifo/hold",
            &json!([sink]).to_string(),
            &[],
        )
        .unwrap()
    });
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut signal = loop {
        if let Ok((socket, _)) = listener.accept() {
            break socket;
        }
        assert!(Instant::now() < deadline, "first action never entered");
        std::thread::sleep(Duration::from_millis(10));
    };
    let mut second = TcpStream::connect(address).unwrap();
    second
        .set_read_timeout(Some(Duration::from_secs(30)))
        .unwrap();
    let body = r#"["second"]"#;
    write!(second, "POST /apps/demo/_actors/Ledger/fifo/record HTTP/1.1\r\nHost: {address}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
    second.shutdown(Shutdown::Write).unwrap();
    signal
        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        .unwrap();
    drop(signal);
    let response: HttpResponse = first.join().unwrap();
    assert_eq!(response.status, 200, "{}", response.body);
    assert_eq!(
        serde_json::from_str::<Value>(&response.body).unwrap(),
        json!(["first"])
    );
    let mut reply = String::new();
    second.read_to_string(&mut reply).unwrap();
    let (_, body) = reply.split_once("\r\n\r\n").unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(body).unwrap(),
        json!(["first", "second"])
    );
}

// Regression: A to B to A must reject with the typed reentrancy error instead of deadlocking.
#[test]
fn actor_reentrancy() {
    let fixture = Fixture::new("reentrancy", false);
    fixture.setup("caller", "cycle");
    assert_eq!(
        fixture.call("Room", "caller", "cycle", json!([])),
        json!("ActorReentrancyError")
    );
    assert_eq!(fixture.call("Room", "caller", "read", json!([])), json!(0));
}

// Regression: reentrancy errors must retain their class when an intermediate callee does not catch.
#[test]
fn uncaught_reentrancy_reaches_caller() {
    let fixture = Fixture::new("uncaught-reentrancy", false);
    fixture.setup("caller", "uncaught-cycle");
    assert_eq!(
        fixture.call("Room", "caller", "catchUncaughtCycle", json!([])),
        json!("ActorReentrancyError")
    );
}

// A worker request is a root transaction: it spawns, calls and sends to actors outside any actor.
#[test]
fn worker_calls_actor_as_root() {
    let fixture = Fixture::new("root", true);
    let added = fixture.server.get("/apps/demo/root/add?n=5");
    assert_eq!(added.status, 200, "{}", added.body);
    assert_eq!(added.body, "5");
    // A detached send staged by a committed root runs after the request finishes.
    assert_eq!(fixture.server.get("/apps/demo/root/send?n=7").body, "sent");
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let read = fixture.server.get("/apps/demo/root/read");
        if read.body == "12" {
            break;
        }
        assert!(Instant::now() < deadline, "ledger stayed at {}, expected 12", read.body);
        std::thread::sleep(Duration::from_millis(25));
    }
    // A root that throws discards its staged sends.
    // Actor ops after the response (in waitUntil) are rejected, so the ledger does not change.
    assert_eq!(fixture.server.get("/apps/demo/root/late").status, 200);
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(fixture.server.get("/apps/demo/root/read").body, "12");
    assert_ne!(fixture.server.get("/apps/demo/root/fail").status, 200);
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(fixture.server.get("/apps/demo/root/read").body, "12");
}

// Regression: enabling worker fetches must leave actor invocations available in the same host process.
#[test]
fn worker_and_actor_same_process() {
    let fixture = Fixture::new("worker", true);
    let response = fixture.server.get("/apps/demo/health");
    assert_eq!(response.status, 200, "{}", response.body);
    assert_eq!(response.body, "actor fixture worker");
    assert_eq!(
        fixture.call("Room", "root", "tick", json!([])),
        json!({"count":1,"calls":1})
    );
    assert_eq!(fixture.server.get("/apps/demo/health").status, 200);
}

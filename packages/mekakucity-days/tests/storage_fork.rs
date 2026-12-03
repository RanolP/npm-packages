mod common;

use common::Server;
use std::path::PathBuf;
use std::time::Duration;

struct Fixture {
    server: Server,
    data: PathBuf,
}

impl Fixture {
    fn new(name: &str, test_mode: bool) -> Self {
        Self::with_args(name, test_mode, &[])
    }

    fn with_args(name: &str, test_mode: bool, more: &[&str]) -> Self {
        let data = std::env::temp_dir().join(format!("katsudou-fork-{name}-{}", std::process::id()));
        let bundle = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/actors/dist/actors.js");
        let worker_dir = data.join("worker");
        std::fs::create_dir_all(&worker_dir).unwrap();
        std::fs::copy(&bundle, worker_dir.join("index.js")).unwrap();
        let worker = format!("demo={}", worker_dir.display());
        let mut extra = vec!["--worker", worker.as_str()];
        if test_mode {
            extra.push("--test-mode");
        }
        extra.extend_from_slice(more);
        let server = Server::spawn_bundle(&data, &extra, &bundle);
        Self { server, data }
    }

    fn root(&self, op: &str) -> common::HttpResponse {
        self.server.get(&format!("/apps/demo/root/{op}"))
    }

    fn ok(&self, op: &str) -> String {
        let response = self.root(op);
        assert_eq!(response.status, 200, "{op}: {}", response.body);
        response.body
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.kill();
        let _ = std::fs::remove_dir_all(&self.data);
    }
}

#[test]
fn fork_isolates_writes_and_drop_restores_the_forked_from_state() {
    let fixture = Fixture::new("isolate", true);
    assert_eq!(fixture.ok("add?n=5"), "5");
    assert_eq!(fixture.ok("fork"), "forked");
    assert_eq!(fixture.ok("add?n=7"), "12");
    assert_eq!(fixture.ok("read"), "12");
    assert_eq!(fixture.ok("drop"), "dropped");
    assert_eq!(fixture.ok("read"), "5");
    assert_eq!(fixture.ok("fork"), "forked");
    assert_eq!(fixture.ok("read"), "5");
}

#[test]
fn dropped_fork_never_runs_its_pending_detached_sends() {
    let fixture = Fixture::new("detached", true);
    assert_eq!(fixture.ok("add?n=5"), "5");
    assert_eq!(fixture.ok("fork"), "forked");
    assert_eq!(fixture.ok("sendlate?n=7"), "sent");
    assert_eq!(fixture.ok("drop"), "dropped");
    std::thread::sleep(Duration::from_millis(600));
    assert_eq!(fixture.ok("read"), "5");
}

#[test]
fn fork_without_test_mode_is_rejected() {
    let fixture = Fixture::new("disabled", false);
    let response = fixture.root("fork");
    assert_ne!(response.status, 200, "{}", response.body);
    assert!(response.body.contains("storage fork needs --test-mode"), "{}", response.body);
}

#[test]
fn fork_after_the_request_touched_an_actor_is_rejected() {
    let fixture = Fixture::new("staged", true);
    let response = fixture.root("fork-after-read");
    assert_ne!(response.status, 200, "{}", response.body);
    assert!(
        response.body.contains("the current request already staged actor work"),
        "{}",
        response.body
    );
}

#[test]
fn fork_does_not_deadlock_with_workers_leaving_on_idle() {
    let fixture = std::sync::Arc::new(Fixture::with_args("idle", true, &["--idle-ms", "50"]));
    for n in 1..=3 {
        fixture.ok(&format!("add?n={n}"));
    }
    std::thread::sleep(Duration::from_millis(50));
    let (sender, receiver) = std::sync::mpsc::channel();
    let forking = fixture.clone();
    std::thread::spawn(move || {
        let _ = sender.send(forking.root("fork"));
    });
    let response = receiver
        .recv_timeout(Duration::from_secs(10))
        .expect("fork hung while workers were leaving on idle");
    assert_eq!(response.status, 200, "{}", response.body);
}

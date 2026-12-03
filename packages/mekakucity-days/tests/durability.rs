//! End-to-end check: durable @state, crash-safe restart, idle isolate unload, failed actions.
//! Run with `pnpm run e2e`; each check prints expected vs actual.
mod common;

use common::Server;
use std::thread;
use std::time::{Duration, Instant};

const COUNTER: &str = "/apps/demo/_actors/Counter";

fn check(name: &str, expected: &str, actual: &str) {
    let verdict = if expected == actual { "ok  " } else { "FAIL" };
    println!("{verdict} {name}: expected {expected} actual {actual}");
    assert_eq!(expected, actual, "{name}");
}

fn live(server: &Server) -> String {
    server.get("/_debug/actors").body
}

#[test]
fn durable_state_idle_unload_and_failed_actions() {
    let data_dir = std::env::temp_dir().join(format!("katsudou-e2e-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&data_dir);

    // a) state accumulates per actor
    let mut server = Server::spawn_with(&data_dir, &[]);
    for (actor, expected) in [("a", "1"), ("a", "2"), ("b", "1")] {
        let response = server.post(&format!("{COUNTER}/{actor}/increment"));
        check(&format!("a) Counter/{actor} increment"), expected, &response.body);
    }

    // b) kill -9, restart on the same data dir
    server.kill();
    let mut server = Server::spawn_with(&data_dir, &["--idle-ms", "1000"]);
    check("b) after kill -9, live isolates", "[]", &live(&server));
    for (actor, expected) in [("a", "3"), ("b", "2")] {
        let response = server.post(&format!("{COUNTER}/{actor}/increment"));
        check(&format!("b) Counter/{actor} increment after restart"), expected, &response.body);
    }

    // c) idle unload at --idle-ms 1000, then reload from the store
    let started = Instant::now();
    let mut remaining = live(&server);
    while remaining != "[]" && started.elapsed() < Duration::from_secs(5) {
        thread::sleep(Duration::from_millis(100));
        remaining = live(&server);
    }
    check("c) isolates after idle", "[]", &remaining);
    let response = server.post(&format!("{COUNTER}/a/increment"));
    check("c) Counter/a increment after unload", "4", &response.body);
    let listing = live(&server);
    check(
        "c) Counter/a isolate live again",
        r#"[{"app":"demo","actorType":"Counter","id":"a","version":4}]"#,
        &listing,
    );

    // d) a throwing action answers 500, commits nothing, and its in-memory change is discarded
    let response = server.post(&format!("{COUNTER}/a/fail"));
    check("d) Counter/a fail status", "500", &response.status.to_string());
    check(
        "d) Counter/a fail body",
        r#"{"error":"actor action failed","message":"counter failed on purpose","name":"Error"}"#,
        &response.body,
    );
    let response = server.post(&format!("{COUNTER}/a/increment"));
    check("d) Counter/a increment after fail", "5", &response.body);
    check(
        "d) Counter/a stored version after fail + increment",
        r#"[{"app":"demo","actorType":"Counter","id":"a","version":5}]"#,
        &live(&server),
    );

    server.kill();
    let _ = std::fs::remove_dir_all(&data_dir);
}

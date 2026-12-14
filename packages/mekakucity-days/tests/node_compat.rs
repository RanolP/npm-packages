//! End-to-end checks: node built-ins inside an actor bundle. Each check prints one "ok" line.
mod common;

use common::{Server, check};
use std::path::{Path, PathBuf};

fn node_bundle() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/node/dist/node.js")
}

fn data_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("days-node-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

fn spawn(dir: &Path, extra: &[&str]) -> Server {
    Server::spawn_bundle(dir, extra, &node_bundle())
}

const FILES: &str = "/apps/demo/_actors/Files";

// Regression caught: an overlay write lost across kill -9 (not in the same commit as @state), or a
// listing/stat that differs after the actor is rebuilt from disk.
#[test]
fn a_files_survive_kill_9() {
    let dir = data_dir("a");
    let mut server = spawn(&dir, &[]);
    assert_eq!(server.post(&format!("{FILES}/a/writeNotes")).status, 200);
    let before = server.post(&format!("{FILES}/a/readNotes")).body;
    check(
        "a) fs write/append/mkdir/readdir/stat",
        r#"{"content":"hello world","list":["a.txt","sub"],"size":11}"#,
        &before,
    );
    server.kill();
    let server = spawn(&dir, &[]);
    let after = server.post(&format!("{FILES}/a/readNotes")).body;
    check("a) same content and listing after kill -9 and restart", &before, &after);
    drop(server);
    let _ = std::fs::remove_dir_all(&dir);
}

fn journal_files(dir: &Path) -> Vec<String> {
    let mut found = Vec::new();
    let mut stack = vec![dir.to_owned()];
    while let Some(next) = stack.pop() {
        for entry in std::fs::read_dir(&next).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path.to_string_lossy().ends_with("-journal") {
                found.push(path.to_string_lossy().into_owned());
            }
        }
    }
    found
}

fn version(server: &Server) -> String {
    let live: serde_json::Value = serde_json::from_str(&server.get("/_debug/actors").body).unwrap();
    live.as_array()
        .and_then(|actors| actors.iter().find(|actor| actor["id"] == "a"))
        .map_or("not live".to_owned(), |actor| actor["version"].to_string())
}

// Regression caught: a throwing action leaving its file writes committed or its SQLite
// transaction open (a hot -journal file that the next open would replay).
#[test]
fn b_throwing_action_leaves_no_file_and_no_journal() {
    let dir = data_dir("b");
    let server = spawn(&dir, &[]);
    assert_eq!(server.post(&format!("{FILES}/a/writeNotes")).status, 200);
    let before = version(&server);
    let failed = server.post(&format!("{FILES}/a/writeThenThrow"));
    check("b) throwing action answers 500", "500", &failed.status.to_string());
    let seen = server.post(&format!("{FILES}/a/hasB"));
    check(
        "b) b.txt absent, @state change discarded",
        r#"{"exists":false,"syncExists":false,"writes":1}"#,
        &seen.body,
    );
    check("b) actor version unchanged", &before, &version(&server));
    check("b) no -journal file", "[]", &format!("{:?}", journal_files(&dir)));
    drop(server);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Accepts connections and keeps each request body.

/// Runs a case in real node 24.22.1 (through mise) and returns everything it printed.
fn node_stdout(case_name: &str) -> String {
    // Parallel tests would each let mise install node and race on its symlinks.
    static MISE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = MISE.lock().unwrap_or_else(|e| e.into_inner());
    let output = std::process::Command::new("mise")
        .args(["exec", "node@24.22.1", "--", "node", "run-in-node.mjs", case_name])
        .current_dir(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/node"))
        .output()
        .expect("mise exec node@24.22.1 runs");
    assert!(output.status.success(), "node failed: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap()
}

fn node_reference(case_name: &str) -> serde_json::Value {
    serde_json::from_str(&node_stdout(case_name)).unwrap()
}

fn actor_result(server: &Server, action: &str) -> serde_json::Value {
    let response = server.post(&format!("{FILES}/a/{action}"));
    assert_eq!(response.status, 200, "{action}: {}", response.body);
    let value: serde_json::Value = serde_json::from_str(&response.body).unwrap();
    // Case actions return JSON text so the exact structure survives the Cloneable return type.
    match value.as_str() {
        Some(text) => serde_json::from_str(text).unwrap(),
        None => value,
    }
}

// Regression caught: a polyfill diverging from node 24 in Buffer encodings, EventEmitter order,
// stream pipeline, util.format/inspect, hashing, or the nextTick/microtask/setImmediate ordering.
#[test]
fn e_builtins_and_ordering_match_node_24() {
    let dir = data_dir("e-node");
    let server = spawn(&dir, &[]);
    for name in ["builtins", "ordering"] {
        let (expected, actual) = (node_reference(name), actor_result(&server, name));
        check(&format!("e) {name} equals node 24.22.1"), &expected.to_string(), &actual.to_string());
    }
    drop(server);
    let _ = std::fs::remove_dir_all(&dir);
}

// Regression caught: node's inspect.js (the second vendored source) rendering a value differently from
// node 24 through util.inspect, util.format, a node:console Console, or the global console.log.
#[test]
fn e_inspect_and_console_match_node_24() {
    let dir = data_dir("e-inspect");
    let log_path = dir.with_extension("stdout");
    let log = std::fs::File::create(&log_path).unwrap();
    let server = Server::spawn_bundle_with_stdout(&dir, &[], &node_bundle(), std::process::Stdio::from(log));
    let (expected, actual) = (node_reference("inspection"), actor_result(&server, "inspection"));
    let values = expected.as_object().unwrap();
    let mut compared = 0;
    for (name, fields) in values {
        for (field, want) in fields.as_object().unwrap() {
            let got = &actual[name][field];
            if want != got {
                check(&format!("e) {name}.{field} equals node 24.22.1"), &want.to_string(), &got.to_string());
            }
            compared += 1;
        }
    }
    assert_eq!(values.len(), actual.as_object().unwrap().len(), "same value names");
    check(&format!("e) util.inspect/format/Console.log of {} values ({compared} renderings) equal node 24.22.1", values.len()), "match", "match");

    actor_result(&server, "consoleLog");
    let between = |text: &str| {
        let start = text.find("<<<begin>>>").expect("begin marker") + "<<<begin>>>".len();
        text[start..text.find("<<<end>>>").expect("end marker")].to_owned()
    };
    let wanted = between(&node_stdout("consoleLog"));
    // The host prints from a script turn; poll briefly until its stdout shows the end marker.
    let mut printed = String::new();
    for _ in 0..50 {
        printed = std::fs::read_to_string(&log_path).unwrap_or_default();
        if printed.contains("<<<end>>>") {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    check("e) global console.log output equals node 24.22.1", &wanted, &between(&printed));
    drop(server);
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_file(&log_path);
}

// Regression caught: real npm packages (csv-parse over node:stream, uuid over node:crypto) behaving
// differently from node 24 once bundled and run on days' polyfills.
#[test]
fn f_npm_packages_match_node_24() {
    let dir = data_dir("f");
    let server = spawn(&dir, &[]);
    let (expected, actual) = (node_reference("packages"), actor_result(&server, "packages"));
    check("f) csv-parse (stream) + uuid v4/v5 (crypto) equal node 24.22.1", &expected.to_string(), &actual.to_string());
    drop(server);
    let _ = std::fs::remove_dir_all(&dir);
}

// Regression caught: node:zlib failing at import (TypeError from the empty binding) or diverging
// from node 24 on deflate bytes, round trips and error codes.
#[test]
fn h_zlib_matches_node_24() {
    let dir = data_dir("h");
    let server = spawn(&dir, &[]);
    let (expected, actual) = (node_reference("zlibCase"), actor_result(&server, "zlibCase"));
    check("h) zlib round trip, inflate, deflate bytes and error codes equal node 24.22.1", &expected.to_string(), &actual.to_string());
    check("h) deflate bytes are the known node output", "789c4b49ac2c56a8cac94c020011960383", actual["deflated"].as_str().unwrap_or("?"));
    drop(server);
    let _ = std::fs::remove_dir_all(&dir);
}

// Regression caught: crypto.subtle throwing (the webhook signature check answered 500) or its digest, HMAC and
// AES-GCM output diverging from node 24 and from the published test vectors.
#[test]
fn i_webcrypto_matches_node_24_and_test_vectors() {
    let dir = data_dir("i");
    let server = spawn(&dir, &[]);
    let (expected, actual) = (node_reference("webcryptoCase"), actor_result(&server, "webcryptoCase"));
    check("i) subtle digest, HMAC, AES-GCM and webhook signature equal node 24.22.1", &expected.to_string(), &actual.to_string());
    check("i) sha256(abc)", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", actual["digest"].as_str().unwrap_or("?"));
    check("i) RFC 4231 case 2 mac", "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843", actual["hmac"]["mac"].as_str().unwrap_or("?"));
    check("i) hmac verify true", "true", &actual["hmac"]["verify"].to_string());
    check("i) hmac verify of a flipped byte false", "false", &actual["hmac"]["verifyFlipped"].to_string());
    check("i) gcm case 2 ciphertext", "0388dace60b6a392f328c2b971b2fe78", actual["gcm"]["case2"]["ciphertext"].as_str().unwrap_or("?"));
    check("i) gcm case 2 tag", "ab6e47d42cec13bdf53a67b21257bddf", actual["gcm"]["case2"]["tag"].as_str().unwrap_or("?"));
    check("i) gcm case 4 tag", "5bc94fbc3221a5db94fae95ae7121a47", actual["gcm"]["case4"]["tag"].as_str().unwrap_or("?"));
    for case in ["case2", "case4"] {
        check(&format!("i) gcm {case} round trips"), "true", &actual["gcm"][case]["roundTrip"].to_string());
        check(&format!("i) gcm {case} tampered tag rejects"), "OperationError", actual["gcm"][case]["rejection"].as_str().unwrap_or("?"));
    }
    check("i) webhook v0 signature equals node:crypto createHmac", actual["webhook"]["node"].as_str().unwrap_or("?"), actual["webhook"]["subtle"].as_str().unwrap_or("?"));
    check("i) webhook signature verifies", "true", &actual["webhook"]["verifies"].to_string());
    drop(server);
    let _ = std::fs::remove_dir_all(&dir);
}

// Regression caught: an algorithm or method days does not implement succeeding silently or throwing
// something other than the named "is not supported in days" error.
#[test]
fn i_webcrypto_unsupported_calls_still_throw_by_name() {
    let dir = data_dir("i-unsupported");
    let server = spawn(&dir, &[]);
    let actual = actor_result(&server, "webcryptoUnsupported");
    let message = |method: &str| format!("crypto.subtle.{method} is not supported in days: WebCrypto is not available");
    for (name, method) in [("generateKeyRsa", "generateKey"), ("exportKey", "exportKey"), ("deriveBits", "deriveBits"), ("importKeyRsa", "importKey"), ("importKeyJwk", "importKey")] {
        check(&format!("i) {name} throws by name"), &message(method), actual[name].as_str().unwrap_or("?"));
    }
    drop(server);
    let _ = std::fs::remove_dir_all(&dir);
}

// Regression caught: node:child_process failing at import (breaking every bundle that merely
// references it) or spawn quietly doing nothing instead of throwing.
#[test]
fn g_child_process_imports_and_spawn_throws() {
    let dir = data_dir("g");
    let server = spawn(&dir, &[]);
    let result = actor_result(&server, "childProcessStub");
    check("g) node:child_process imports (spawn is a function)", "function", result["imported"].as_str().unwrap_or("?"));
    check("g) spawn throws not supported", "true", &result["message"].as_str().unwrap_or("").contains("child_process.spawn is not supported").to_string());
    let stubs = actor_result(&server, "unsupportedStubs");
    check("g) http.request and net.connect throw not supported", "true", &stubs.as_array().unwrap().iter().all(|m| m.as_str().unwrap_or("").contains("not supported")).to_string());
    drop(server);
    let _ = std::fs::remove_dir_all(&dir);
}

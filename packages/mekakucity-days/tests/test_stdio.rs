mod common;

use std::io::{Read, Write};
use std::process::{Command, Stdio};

fn frame(payload: &[u8]) -> Vec<u8> {
    let mut out = (payload.len() as u32).to_le_bytes().to_vec();
    out.extend_from_slice(payload);
    out
}

#[test]
fn frames_roundtrip_and_stdout_carries_only_frames() {
    let dir = std::env::temp_dir().join(format!("katsudou-test-stdio-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let entry = dir.join("entry.js");
    std::fs::write(
        &entry,
        r#"
const ops = Deno.core.ops;
console.log("noise on stdout");
for (;;) {
  const got = await ops.op_k_test_frame_read();
  if (got[0] === 0) break;
  ops.op_k_test_frame_write(got.subarray(1));
}
"#,
    )
    .unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_katsudou"))
        .arg("--app")
        .arg(format!("demo={}", common::default_bundle().display()))
        .args(["--test-stdio", "--entry"])
        .arg(&entry)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("start katsudou");
    let big: Vec<u8> = (0..70_000u32).map(|n| (n % 251) as u8).collect();
    let payloads: [&[u8]; 3] = [b"first", &[0, 255, 1, 2], &big];
    let mut stdin = child.stdin.take().unwrap();
    for payload in payloads {
        stdin.write_all(&frame(payload)).unwrap();
    }
    drop(stdin);
    let mut stdout = Vec::new();
    child.stdout.take().unwrap().read_to_end(&mut stdout).unwrap();
    let status = child.wait().unwrap();
    assert!(status.success(), "entry settled: {status}");
    let expected: Vec<u8> = payloads.iter().flat_map(|payload| frame(payload)).collect();
    assert!(stdout == expected, "stdout is exactly the echoed frames ({} bytes vs {})", stdout.len(), expected.len());
    let _ = std::fs::remove_dir_all(&dir);
}

fn run_entry(name: &str, setup: impl FnOnce(&std::path::Path), source: &str) -> String {
    let dir = std::env::temp_dir().join(format!("katsudou-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::os::unix::fs::symlink(concat!(env!("CARGO_MANIFEST_DIR"), "/node_modules"), dir.join("node_modules")).unwrap();
    setup(&dir);
    let entry = dir.join("entry.mjs");
    std::fs::write(&entry, source).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_katsudou"))
        .arg("--app")
        .arg(format!("demo={}", common::default_bundle().display()))
        .args(["--test-stdio", "--entry"])
        .arg(&entry)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("start katsudou");
    let mut stdout = Vec::new();
    child.stdout.take().unwrap().read_to_end(&mut stdout).unwrap();
    let status = child.wait().unwrap();
    assert!(status.success(), "entry settled: {status}");
    let _ = std::fs::remove_dir_all(&dir);
    assert!(stdout.len() >= 4, "the entry wrote a result frame");
    String::from_utf8(stdout[4..].to_vec()).unwrap()
}

const REPORT: &str = "const send = (text) => Deno.core.ops.op_k_test_frame_write(new TextEncoder().encode(text));\n";

#[test]
fn test_heap_imports_vitest_worker_and_node_compat() {
    let worker = run_entry(
        "vitest-worker",
        |_| {},
        &format!("{REPORT}const m = await import('vitest/worker');\nsend(Object.keys(m).join(','));\n"),
    );
    assert!(worker.contains("init"), "vitest/worker exports its entry points: {worker}");

    let compat = run_entry(
        "node-compat",
        |dir| {
            let pkg = dir.join("node_modules/compat-cjs");
            std::fs::create_dir_all(&pkg).unwrap();
            std::fs::write(pkg.join("package.json"), r#"{"name":"compat-cjs","main":"main.js"}"#).unwrap();
            std::fs::write(pkg.join("main.js"), "exports.answer = 42;\n").unwrap();
            std::fs::write(dir.join("data.txt"), "from disk").unwrap();
        },
        &format!(
            r#"{REPORT}
import vm from 'node:vm';
import v8 from 'node:v8';
import fs from 'node:fs';
import {{ createRequire }} from 'node:module';
const require = createRequire(import.meta.url);
const seen = [];
process.on('custom', (value) => seen.push(value));
process.emit('custom', 7);
const t0 = performance.now();
const out = {{
  vm: vm.runInThisContext('1 + 2', {{ filename: 'file:///probe.js' }}),
  v8: v8.deserialize(v8.serialize({{ a: [1, 2, {{ b: 'c' }}] }})).a[2].b,
  cjs: require('compat-cjs').answer,
  read: fs.readFileSync(new URL('./data.txt', import.meta.url), 'utf8'),
  clock: performance.now() >= t0,
  event: seen[0],
}};
send(JSON.stringify(out));
"#
        ),
    );
    let out: serde_json::Value = serde_json::from_str(&compat).expect("result is json");
    assert_eq!(out, serde_json::json!({"vm": 3, "v8": "c", "cjs": 42, "read": "from disk", "clock": true, "event": 7}));
}

#[test]
fn throwing_entry_exits_nonzero_with_the_error_on_stderr() {
    let dir = std::env::temp_dir().join(format!("katsudou-test-stdio-throw-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    for (name, source) in [
        ("sync.js", "throw new Error('entry boom sync');"),
        ("async.js", "await Promise.resolve(); throw new Error('entry boom async');"),
    ] {
        let entry = dir.join(name);
        std::fs::write(&entry, source).unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_katsudou"))
            .arg("--app")
            .arg(format!("demo={}", common::default_bundle().display()))
            .args(["--test-stdio", "--entry"])
            .arg(&entry)
            .stdin(Stdio::null())
            .output()
            .expect("run katsudou");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(!output.status.success(), "{name} must fail: {stderr}");
        assert!(stderr.contains("entry boom"), "{name} stderr carries the message: {stderr}");
        assert!(output.stdout.is_empty(), "{name} stdout stays frame-only");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

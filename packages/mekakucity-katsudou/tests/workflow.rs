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
        let root = std::env::temp_dir().join(format!("katsudou-wf-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        Self { data: root.join("data"), log: root.join("log.txt") }
    }

    fn lines(&self) -> Vec<String> {
        std::fs::read_to_string(&self.log).unwrap_or_default().lines().filter_map(|l| l.strip_prefix("LOG ")).map(str::to_owned).collect()
    }

    fn count(&self, line: &str) -> usize {
        self.lines().iter().filter(|l| l.as_str() == line).count()
    }

    fn wait_for(&self, line: &str, seconds: u64) {
        let deadline = Instant::now() + Duration::from_secs(seconds);
        while self.count(line) == 0 {
            assert!(Instant::now() < deadline, "never saw {line:?}; log: {:?}", self.lines());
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
        Self::spawn_with(sandbox, "open")
    }

    fn spawn_with(sandbox: &Sandbox, gate: &str) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let bundle = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/worker/workflow");
        let child = Command::new(env!("CARGO_BIN_EXE_katsudou"))
            .arg("--data-dir")
            .arg(&sandbox.data)
            .args(["--listen", &address.to_string(), "--worker"])
            .arg(format!("app={}", bundle.display()))
            .arg("--var")
            .arg(format!("app:GATE={gate}"))
            .stdout(Stdio::null())
            .stderr(Stdio::from(std::fs::OpenOptions::new().create(true).append(true).open(&sandbox.log).unwrap()))
            .spawn()
            .expect("start katsudou");
        let mut host = Self { child, address };
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if request(address, "/apps/app/ready").map(|(s, _)| s == 200).unwrap_or(false) {
                return host;
            }
            if let Some(status) = host.child.try_wait().unwrap() {
                panic!("katsudou exited during startup with {status}");
            }
            assert!(Instant::now() < deadline, "worker never became ready");
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    fn start(&self, id: &str, mode: &str, ms: u64) -> u16 {
        request(self.address, &format!("/apps/app/start?id={id}&mode={mode}&ms={ms}")).unwrap().0
    }

    fn status(&self, id: &str) -> String {
        request(self.address, &format!("/apps/app/status?id={id}")).unwrap().1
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
    write!(stream, "GET {path} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n")?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw)?;
    let text = String::from_utf8_lossy(&raw).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    Ok((head.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0), body.to_owned()))
}

fn wait_status(host: &Host, id: &str, want: &str) {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let body = host.status(id);
        if body.contains(&format!("\"status\":\"{want}\"")) {
            return;
        }
        assert!(Instant::now() < deadline, "{id} never reached {want}; last: {body}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn create_batch_skips_an_existing_id() {
    let sandbox = Sandbox::new("skip");
    let host = Host::spawn(&sandbox);
    assert_eq!(host.start("same", "plain", 0), 202);
    wait_status(&host, "same", "complete");
    assert_eq!(host.start("same", "plain", 0), 202);
    assert_eq!(host.start("same", "plain", 0), 202);
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(sandbox.count("start same"), 1, "{:?}", sandbox.lines());
    assert_eq!(host.start("other", "plain", 0), 202);
    wait_status(&host, "other", "complete");
    assert_eq!(sandbox.count("start other"), 1);
}

#[test]
fn recorded_step_result_is_not_rerun_after_kill_9() {
    let sandbox = Sandbox::new("kill");
    let host = Host::spawn_with(&sandbox, "closed");
    assert_eq!(host.start("w1", "gate", 0), 202);
    sandbox.wait_for("a-run w1", 10);
    host.kill9();
    assert_eq!(sandbox.count("done w1 41"), 0);
    let host = Host::spawn(&sandbox);
    wait_status(&host, "w1", "complete");
    assert_eq!(sandbox.count("a-run w1"), 1, "step a must not re-run: {:?}", sandbox.lines());
    assert_eq!(sandbox.count("start w1"), 2, "run() re-executes from the top");
    assert_eq!(sandbox.count("b-run w1"), 1);
    assert_eq!(sandbox.count("done w1 41"), 1);
    assert!(host.status("w1").contains("\"output\":42"), "{}", host.status("w1"));
}

#[test]
fn sleep_survives_restart_and_fires_once() {
    let sandbox = Sandbox::new("sleep");
    let host = Host::spawn(&sandbox);
    let begun = Instant::now();
    assert_eq!(host.start("s1", "sleep", 3000), 202);
    sandbox.wait_for("a-run s1", 10);
    host.kill9();
    assert_eq!(sandbox.count("woke s1"), 0);
    let host = Host::spawn(&sandbox);
    sandbox.wait_for("woke s1", 20);
    assert!(begun.elapsed() >= Duration::from_millis(2900), "woke early: {:?}", begun.elapsed());
    assert!(begun.elapsed() < Duration::from_millis(9000), "sleep restarted from zero: {:?}", begun.elapsed());
    wait_status(&host, "s1", "complete");
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(sandbox.count("woke s1"), 1);
    host.kill9();
    // A restart after completion (and after the deadline) neither re-sleeps nor re-fires.
    let host = Host::spawn(&sandbox);
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(sandbox.count("woke s1"), 1);
    assert_eq!(sandbox.count("start s1"), 2);
    drop(host);
}

#[test]
fn step_results_keep_dates_on_first_run_and_replay() {
    let sandbox = Sandbox::new("date");
    let host = Host::spawn_with(&sandbox, "closed");
    assert_eq!(host.start("d1", "date", 0), 202);
    sandbox.wait_for("date d1 true 1700000000000 bigint 2", 10);
    host.kill9();
    let host = Host::spawn(&sandbox);
    wait_status(&host, "d1", "complete");
    assert_eq!(sandbox.count("date d1 true 1700000000000 bigint 2"), 2, "replay must decode the recorded step: {:?}", sandbox.lines());
    assert_eq!(sandbox.count("a-run d1"), 1);
}

#[test]
fn non_retryable_stops_and_plain_error_retries() {
    let sandbox = Sandbox::new("retry");
    let host = Host::spawn(&sandbox);
    assert_eq!(host.start("f1", "fatal", 0), 202);
    wait_status(&host, "f1", "errored");
    assert_eq!(sandbox.count("fatal-try f1"), 1, "{:?}", sandbox.lines());
    assert_eq!(host.start("p1", "plain", 0), 202);
    wait_status(&host, "p1", "complete");
    assert_eq!(sandbox.count("flaky-try p1"), 3, "{:?}", sandbox.lines());
}

#![allow(dead_code)]
use std::io::{self, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use std::time::{Duration, Instant};

static SEQUENCE: AtomicUsize = AtomicUsize::new(0);

pub fn default_bundle() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/counter/dist/counter.js")
}

pub fn check(name: &str, expected: &str, actual: &str) {
    let verdict = if expected == actual { "ok  " } else { "FAIL" };
    println!("{verdict} {name}: expected {expected} actual {actual}");
    assert_eq!(expected, actual, "{name}");
}

pub struct Server {
    child: Child,
    pub address: SocketAddr,
    data_dir: PathBuf,
    owns_data_dir: bool,
}

impl Server {
    /// Fresh temporary data dir, removed when the server is dropped.
    pub fn spawn() -> Self {
        let data_dir = std::env::temp_dir().join(format!(
            "katsudou-test-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        let mut server = Self::spawn_with(&data_dir, &[]);
        server.owns_data_dir = true;
        server
    }

    pub fn spawn_with(data_dir: &Path, extra: &[&str]) -> Self {
        Self::spawn_bundle(data_dir, extra, &default_bundle())
    }

    pub fn spawn_bundle(data_dir: &Path, extra: &[&str], bundle: &Path) -> Self {
        Self::spawn_bundle_with_stdout(data_dir, extra, bundle, Stdio::inherit())
    }

    /// Same as spawn_bundle, with the host's stdout (where console.log lands) sent somewhere a test can read.
    pub fn spawn_bundle_with_stdout(
        data_dir: &Path,
        extra: &[&str],
        bundle: &Path,
        stdout: Stdio,
    ) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("reserve a free port");
        let address = listener.local_addr().expect("read the free port");
        drop(listener);

        assert!(bundle.is_file(), "counter fixture bundle is missing");
        let child = Command::new(env!("CARGO_BIN_EXE_katsudou"))
            .args(["--listen", &address.to_string(), "--data-dir"])
            .arg(data_dir)
            .args(extra)
            .arg("--app")
            .arg(format!("demo={}", bundle.display()))
            .stdout(stdout)
            .stderr(Stdio::inherit())
            .spawn()
            .expect("start katsudou");
        let mut server = Self {
            child,
            address,
            data_dir: data_dir.to_owned(),
            owns_data_dir: false,
        };
        let deadline = Instant::now() + Duration::from_secs(10);

        loop {
            if post_to(address, "/apps/missing/_actors/Counter/a/increment").is_ok() {
                return server;
            }
            if let Some(status) = server.child.try_wait().expect("read katsudou status") {
                panic!("katsudou exited during startup with {status}");
            }
            assert!(Instant::now() < deadline, "katsudou startup timed out");
            thread::sleep(Duration::from_millis(10));
        }
    }

    pub fn post(&self, path: &str) -> HttpResponse {
        post_to(self.address, path).expect("send request to katsudou")
    }

    pub fn post_body(&self, path: &str, body: &str) -> HttpResponse {
        post_body_to(self.address, path, body).expect("send request to katsudou")
    }
}

impl Server {
    /// SIGKILL: no shutdown hook runs.
    pub fn kill(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }

    pub fn post_with(&self, path: &str, body: &str, headers: &[(&str, &str)]) -> HttpResponse {
        request_with(self.address, "POST", path, body, headers).expect("send request to katsudou")
    }

    pub fn get(&self, path: &str) -> HttpResponse {
        request_to(self.address, "GET", path, "").expect("send request to katsudou")
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.kill();
        if self.owns_data_dir {
            let _ = std::fs::remove_dir_all(&self.data_dir);
        }
    }
}

pub struct HttpResponse {
    pub status: u16,
    pub headers: String,
    pub body: String,
}

impl HttpResponse {
    pub fn header(&self, name: &str) -> Option<String> {
        self.headers.lines().skip(1).find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case(name)
                .then(|| value.trim().to_owned())
        })
    }
}

fn post_to(address: SocketAddr, path: &str) -> io::Result<HttpResponse> {
    post_body_to(address, path, "[]")
}

fn post_body_to(address: SocketAddr, path: &str, body: &str) -> io::Result<HttpResponse> {
    request_to(address, "POST", path, body)
}

fn request_to(
    address: SocketAddr,
    method: &str,
    path: &str,
    body: &str,
) -> io::Result<HttpResponse> {
    request_with(address, method, path, body, &[])
}

/// A blocking request; the long read timeout covers actions that wait on timers.
pub fn request_with(
    address: SocketAddr,
    method: &str,
    path: &str,
    body: &str,
    headers: &[(&str, &str)],
) -> io::Result<HttpResponse> {
    let mut stream = TcpStream::connect(address)?;
    stream.set_read_timeout(Some(Duration::from_secs(90)))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;
    let extra: String = headers
        .iter()
        .map(|(name, value)| format!("{name}: {value}\r\n"))
        .collect();
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {address}\r\nContent-Type: application/json\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len(),
    );
    stream.write_all(request.as_bytes())?;
    stream.shutdown(Shutdown::Write)?;

    let mut response = Vec::new();
    stream.read_to_end(&mut response)?;
    parse_response(&response)
}

fn parse_response(response: &[u8]) -> io::Result<HttpResponse> {
    let Some(header_end) = response.windows(4).position(|window| window == b"\r\n\r\n") else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "HTTP response has no header terminator",
        ));
    };
    let headers = std::str::from_utf8(&response[..header_end])
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    let status = headers
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "HTTP status is missing"))?
        .parse()
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    let body = String::from_utf8(response[header_end + 4..].to_vec())
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    Ok(HttpResponse {
        status,
        headers: headers.to_owned(),
        body,
    })
}

pub fn assert_post(server: &Server, path: &str, status: u16, body: &str) {
    let response = server.post(path);
    assert_eq!(response.status, status, "{path}");
    assert_eq!(response.body, body, "{path}");
}

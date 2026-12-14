mod common;

use common::{Server, assert_post};
use socket2::Socket;
use std::io::Write;
use std::net::TcpStream;
use std::thread;
use std::time::Duration;

#[test]
fn actor_instances_keep_isolated_state_when_requests_return_to_an_earlier_actor() {
    let server = Server::spawn();

    assert_post(&server, "/apps/demo/_actors/Counter/a/increment", 200, "1");
    assert_post(&server, "/apps/demo/_actors/Counter/a/increment", 200, "2");
    assert_post(&server, "/apps/demo/_actors/Counter/b/increment", 200, "1");
    assert_post(
        &server,
        "/apps/demo/_actors/Counter/b/moduleCalls",
        200,
        "0",
    );
    assert_post(&server, "/apps/demo/_actors/Counter/a/increment", 200, "3");
    assert_post(
        &server,
        "/apps/demo/_actors/Counter/a/moduleCalls",
        200,
        "0",
    );
}

#[test]
fn unknown_route_segments_return_named_404_json() {
    let server = Server::spawn();

    assert_post(
        &server,
        "/apps/missing/_actors/Counter/a/increment",
        404,
        r#"{"error":"unknown app","appId":"missing"}"#,
    );
    assert_post(
        &server,
        "/apps/demo/_actors/Missing/a/increment",
        404,
        r#"{"error":"unknown actor type","actorType":"Missing"}"#,
    );
    assert_post(
        &server,
        "/apps/demo/_actors/Counter/a/missing",
        404,
        r#"{"error":"unknown action","action":"missing"}"#,
    );
}

#[test]
fn non_array_body_returns_400_json() {
    let server = Server::spawn();
    let path = "/apps/demo/_actors/Counter/a/increment";
    let response = server.post_body(path, "{}");

    assert_eq!(response.status, 400, "{path}");
    assert_eq!(
        response.body, r#"{"error":"request body must be a JSON array"}"#,
        "{path}"
    );
}

#[test]
fn reset_client_does_not_stop_server() {
    let server = Server::spawn();
    let stream = TcpStream::connect(server.address).expect("connect reset client");
    let socket = Socket::from(stream);
    socket
        .set_linger(Some(Duration::ZERO))
        .expect("enable reset-on-close");
    let request = format!(
        "POST /apps/missing/_actors/Counter/a/increment HTTP/1.1\r\nHost: {}\r\nContent-Length: 2\r\n\r\n[]",
        server.address
    );
    (&socket)
        .write_all(request.as_bytes())
        .expect("send reset request");
    drop(socket);
    thread::sleep(Duration::from_millis(50));

    assert_post(&server, "/apps/demo/_actors/Counter/a/increment", 200, "1");
}

//! The real HTTP client against a local server. It runs with the `fetch` feature (the default).
#![cfg(feature = "fetch")]

use std::time::Duration;

use asterra_client_core::fetch::ReqwestGet;
use asterra_client_core::well_known::{FetchError, HttpGet, MAX_BODY_BYTES};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use url::Url;

/// Serves one connection with `response`, and returns the request text.
async fn serve_once(response: Vec<u8>, delay: Duration) -> (Url, tokio::task::JoinHandle<String>) {
	let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
	let url = Url::parse(&format!(
		"http://{}/.well-known/asterra",
		listener.local_addr().unwrap()
	))
	.unwrap();
	let task = tokio::spawn(async move {
		let (mut socket, _) = listener.accept().await.unwrap();
		let mut request = vec![0u8; 4096];
		let n = socket.read(&mut request).await.unwrap();
		tokio::time::sleep(delay).await;
		let _ = socket.write_all(&response).await;
		let _ = socket.shutdown().await;
		String::from_utf8_lossy(&request[..n]).into_owned()
	});
	(url, task)
}

fn response(status: &str, headers: &str, body: &[u8]) -> Vec<u8> {
	let mut out = format!(
		"HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n{headers}\r\n",
		body.len()
	)
	.into_bytes();
	out.extend_from_slice(body);
	out
}

#[tokio::test]
async fn a_308_is_returned_and_not_followed() {
	let (url, task) = serve_once(
		response(
			"308 Permanent Redirect",
			"location: https://other.example/.well-known/asterra\r\n",
			b"",
		),
		Duration::ZERO,
	)
	.await;
	let reply = ReqwestGet::new("test").unwrap().get(&url).await.unwrap();
	assert_eq!(reply.status, 308);
	assert_eq!(
		reply.location.as_deref(),
		Some("https://other.example/.well-known/asterra")
	);
	let request = task.await.unwrap().to_lowercase();
	assert!(!request.contains("cookie:"), "the request has no cookie: {request}");
	assert!(request.contains("user-agent: asterra-app/test"));
}

#[tokio::test]
async fn a_body_over_the_limit_is_refused() {
	let (url, _task) = serve_once(response("200 OK", "", &vec![b'x'; MAX_BODY_BYTES + 1]), Duration::ZERO).await;
	assert_eq!(
		ReqwestGet::new("test").unwrap().get(&url).await,
		Err(FetchError::TooLarge)
	);
}

#[tokio::test]
async fn a_slow_server_times_out() {
	let (url, _task) = serve_once(response("200 OK", "", b"{}"), Duration::from_secs(5)).await;
	let client = ReqwestGet::with_timeouts("test", Duration::from_millis(200), Duration::from_millis(200)).unwrap();
	assert_eq!(client.get(&url).await, Err(FetchError::Timeout));
}

#![allow(dead_code)]

use std::future::Future;
use std::path::PathBuf;
use std::pin::pin;
use std::task::{Context, Poll, Waker};

/// Reads a file from `fixtures/client/` at the root of the repository.
pub fn fixture(name: &str) -> serde_json::Value {
	let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
		.join("../../../../../fixtures/client")
		.join(name);
	let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
	serde_json::from_str(&text).expect("a fixture is valid JSON")
}

pub fn strings(value: &serde_json::Value) -> Vec<String> {
	value
		.as_array()
		.expect("an array")
		.iter()
		.map(|v| v.as_str().expect("a string").to_owned())
		.collect()
}

/// Runs a future that never waits. The fakes in these tests answer at once.
pub fn block_on<F: Future>(future: F) -> F::Output {
	let mut future = pin!(future);
	let mut context = Context::from_waker(Waker::noop());
	loop {
		if let Poll::Ready(value) = future.as_mut().poll(&mut context) {
			return value;
		}
	}
}

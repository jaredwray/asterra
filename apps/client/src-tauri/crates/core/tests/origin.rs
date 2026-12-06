mod common;

use asterra_client_core::origin::{HostError, parse_typed_host};
use url::Url;

#[test]
fn shared_vectors() {
	let vectors = common::fixture("hostnames.json");
	for case in vectors["accept"].as_array().unwrap() {
		let input = case["input"].as_str().unwrap();
		let origin = parse_typed_host(input, false).unwrap_or_else(|e| panic!("accept {input:?}: {e}"));
		assert_eq!(origin.to_string(), case["origin"].as_str().unwrap(), "input {input:?}");
	}
	for input in common::strings(&vectors["refuse"]) {
		assert!(parse_typed_host(&input, false).is_err(), "refuse {input:?}");
	}
	for case in vectors["local"].as_array().unwrap() {
		let input = case["input"].as_str().unwrap();
		assert!(
			parse_typed_host(input, false).is_err(),
			"a release build refuses {input:?}"
		);
		let origin = parse_typed_host(input, true).unwrap_or_else(|e| panic!("local {input:?}: {e}"));
		assert_eq!(origin.to_string(), case["origin"].as_str().unwrap());
	}
	for input in common::strings(&vectors["local_refuse"]) {
		assert!(parse_typed_host(&input, true).is_err(), "local refuse {input:?}");
	}
}

#[test]
fn errors_name_the_problem() {
	assert_eq!(parse_typed_host("", false), Err(HostError::Empty));
	assert_eq!(parse_typed_host("http://a.example", false), Err(HostError::Scheme));
	assert_eq!(parse_typed_host("a.example:8443", false), Err(HostError::Port));
	assert_eq!(parse_typed_host("a.example/chat", false), Err(HostError::Path));
	assert_eq!(parse_typed_host("me@a.example", false), Err(HostError::UserInfo));
	assert_eq!(parse_typed_host("10.0.0.1", false), Err(HostError::IpAddress));
}

#[test]
fn matches_compares_scheme_host_and_port() {
	let origin = parse_typed_host("work.example.com", false).unwrap();
	assert!(origin.matches(&Url::parse("https://work.example.com/chat").unwrap()));
	assert!(origin.matches(&Url::parse("https://work.example.com:443/").unwrap()));
	for other in [
		"http://work.example.com/",
		"https://work.example.com:8443/",
		"https://evil.work.example.com/",
		"https://work.example.com.evil.example/",
		"https://example.com/",
	] {
		assert!(!origin.matches(&Url::parse(other).unwrap()), "{other}");
	}
}

#[test]
fn join_stays_on_the_origin() {
	let origin = parse_typed_host("work.example.com", false).unwrap();
	assert_eq!(
		origin.join("/chat/rm_a/1").unwrap().as_str(),
		"https://work.example.com/chat/rm_a/1"
	);
	assert!(origin.join("//evil.example/x").is_none());
	assert!(origin.join("chat").is_none());
}

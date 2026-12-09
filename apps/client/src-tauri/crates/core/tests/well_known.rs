mod common;

use std::collections::HashMap;
use std::sync::Mutex;

use asterra_client_core::well_known::{
	FetchError, HttpGet, HttpReply, MAX_BODY_BYTES, Step, Verifier, VerifyError, parse, verify_host,
};
use url::Url;

/// A fake server: one answer for each URL, and a log of the requests.
#[derive(Default)]
struct Fake {
	answers: HashMap<String, HttpReply>,
	requests: Mutex<Vec<String>>,
}

impl Fake {
	fn with(mut self, url: &str, status: u16, location: Option<&str>, body: &str) -> Self {
		self.answers.insert(
			url.into(),
			HttpReply {
				status,
				location: location.map(Into::into),
				body: body.as_bytes().to_vec(),
			},
		);
		self
	}
}

impl HttpGet for Fake {
	fn get(&self, url: &Url) -> impl Future<Output = Result<HttpReply, FetchError>> + Send {
		self.requests.lock().unwrap().push(url.to_string());
		let answer = self.answers.get(url.as_str()).cloned().ok_or(FetchError::Connect);
		async move { answer }
	}
}

fn doc(host: &str) -> String {
	format!(r#"{{"product":"asterra","host":"{host}","api":1,"capabilities":{{"native_bridge":1}}}}"#)
}

const TYPED: &str = "https://work.example.com/.well-known/asterra";
const CANONICAL: &str = "https://work.canonical.example/.well-known/asterra";

#[test]
fn a_host_with_the_document_is_saved_with_no_confirm() {
	let fake = Fake::default().with(TYPED, 200, None, &doc("work.example.com"));
	let verified = common::block_on(verify_host("work.example.com", &fake, false)).unwrap();
	assert_eq!(verified.origin.to_string(), "https://work.example.com");
	assert!(!verified.needs_confirm);
	assert_eq!(*fake.requests.lock().unwrap(), vec![TYPED.to_owned()]);
}

#[test]
fn a_host_without_the_document_is_refused() {
	for (status, body) in [(404, "not found"), (200, "<html>"), (500, ""), (200, "{}")] {
		let fake = Fake::default().with(TYPED, status, None, body);
		let result = common::block_on(verify_host("work.example.com", &fake, false));
		assert_eq!(result, Err(VerifyError::NotAsterra), "status {status} body {body:?}");
	}
}

#[test]
fn a_host_value_that_is_not_the_final_hostname_is_refused() {
	let fake = Fake::default().with(TYPED, 200, None, &doc("other.example.com"));
	assert_eq!(
		common::block_on(verify_host("work.example.com", &fake, false)),
		Err(VerifyError::HostMismatch)
	);
}

#[test]
fn one_308_to_the_canonical_host_needs_a_confirm() {
	let fake = Fake::default().with(TYPED, 308, Some(CANONICAL), "").with(
		CANONICAL,
		200,
		None,
		&doc("work.canonical.example"),
	);
	let verified = common::block_on(verify_host("work.example.com", &fake, false)).unwrap();
	assert_eq!(verified.origin.to_string(), "https://work.canonical.example");
	assert_eq!(verified.typed_host, "work.example.com");
	assert_eq!(verified.final_host, "work.canonical.example");
	assert!(verified.needs_confirm);
}

#[test]
fn after_a_308_the_host_value_must_be_the_canonical_hostname() {
	let fake =
		Fake::default()
			.with(TYPED, 308, Some(CANONICAL), "")
			.with(CANONICAL, 200, None, &doc("work.example.com"));
	assert_eq!(
		common::block_on(verify_host("work.example.com", &fake, false)),
		Err(VerifyError::HostMismatch)
	);
}

#[test]
fn a_second_redirect_is_refused() {
	let third = "https://third.example/.well-known/asterra";
	let fake = Fake::default()
		.with(TYPED, 308, Some(CANONICAL), "")
		.with(CANONICAL, 308, Some(third), "")
		.with(third, 200, None, &doc("third.example"));
	assert_eq!(
		common::block_on(verify_host("work.example.com", &fake, false)),
		Err(VerifyError::Redirect)
	);
}

#[test]
fn a_redirect_target_must_obey_the_origin_rules() {
	for target in [
		"https://work.canonical.example/other",
		"https://work.canonical.example/.well-known/asterra?x=1",
		"https://work.canonical.example:8443/.well-known/asterra",
		"http://work.canonical.example/.well-known/asterra",
		"https://user@work.canonical.example/.well-known/asterra",
		"https://10.0.0.1/.well-known/asterra",
		"/.well-known/asterra",
	] {
		let mut fake = Fake::default().with(TYPED, 308, Some(target), "");
		if let Ok(url) = Url::parse(target) {
			fake = fake.with(url.as_str(), 200, None, &doc("work.canonical.example"));
		}
		assert_eq!(
			common::block_on(verify_host("work.example.com", &fake, false)),
			Err(VerifyError::Redirect),
			"{target}"
		);
	}
}

#[test]
fn other_redirect_codes_are_refused() {
	for status in [301, 302, 303, 307] {
		let fake = Fake::default().with(TYPED, status, Some(CANONICAL), "");
		assert_eq!(
			common::block_on(verify_host("work.example.com", &fake, false)),
			Err(VerifyError::Redirect),
			"{status}"
		);
	}
}

#[test]
fn a_body_over_the_limit_is_refused() {
	let mut verifier = Verifier::start("work.example.com", false).unwrap().0;
	let reply = HttpReply {
		status: 200,
		location: None,
		body: vec![b' '; MAX_BODY_BYTES + 1],
	};
	assert_eq!(verifier.on_reply(&reply), Err(VerifyError::Fetch(FetchError::TooLarge)));
}

#[test]
fn the_first_step_reads_the_well_known_url() {
	let (_, url) = Verifier::start("Work.Example.com", false).unwrap();
	assert_eq!(url.as_str(), TYPED);
	assert!(matches!(
		Verifier::start("http://localhost:8787", false),
		Err(VerifyError::Host(_))
	));
	let (mut verifier, url) = Verifier::start("http://localhost:8787", true).unwrap();
	assert_eq!(url.as_str(), "http://localhost:8787/.well-known/asterra");
	let reply = HttpReply {
		status: 200,
		location: None,
		body: doc("localhost").into_bytes(),
	};
	assert!(matches!(verifier.on_reply(&reply), Ok(Step::Done(v)) if v.origin.to_string() == "http://localhost:8787"));
}

#[test]
fn shared_document_vectors() {
	let vectors = common::fixture("well-known.json");
	for body in vectors["valid"].as_array().unwrap() {
		assert!(parse(body.to_string().as_bytes()).is_ok(), "valid {body}");
	}
	for body in vectors["invalid"].as_array().unwrap() {
		assert!(parse(body.to_string().as_bytes()).is_err(), "invalid {body}");
	}
}

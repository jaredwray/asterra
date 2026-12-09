use asterra_client_core::nav::{EXTERNAL_BURST, EXTERNAL_REFILL_MS, NavDecision, NavGuard, NavRequest};
use asterra_client_core::origin::parse_typed_host;
use url::Url;

fn url(text: &str) -> Url {
	Url::parse(text).unwrap()
}

#[test]
fn navigation_rules() {
	let origin = parse_typed_host("a.example.com", false).unwrap();
	let mut guard = NavGuard::new();
	let mut decide = |target: &str, new_window: bool, focused: bool| {
		let target = url(target);
		guard.decide(
			NavRequest {
				target: &target,
				workspace: Some(&origin),
				new_window,
				window_focused: focused,
			},
			0,
		)
	};
	assert_eq!(decide("https://a.example.com/chat", false, false), NavDecision::Allow);
	assert_eq!(decide("about:blank", false, false), NavDecision::Allow);
	assert_eq!(
		decide("https://a.example.com/chat", true, true),
		NavDecision::OpenExternal(url("https://a.example.com/chat"))
	);
	assert_eq!(
		decide("https://b.example.com/", false, false),
		NavDecision::Cancel,
		"an unfocused window opens nothing"
	);
	assert_eq!(
		decide("https://b.example.com/", false, true),
		NavDecision::OpenExternal(url("https://b.example.com/"))
	);
	assert_eq!(
		decide("mailto:ana@example.com", false, true),
		NavDecision::OpenExternal(url("mailto:ana@example.com"))
	);
	for refused in [
		"http://b.example.com/",
		"javascript:alert(1)",
		"file:///etc/passwd",
		"data:text/html,x",
		"tel:123",
		"https://u:p@b.example.com/",
	] {
		assert_eq!(decide(refused, false, true), NavDecision::Cancel, "{refused}");
	}
}

#[test]
fn external_links_have_a_rate_limit() {
	let origin = parse_typed_host("a.example.com", false).unwrap();
	let target = url("https://b.example.com/");
	let mut guard = NavGuard::new();
	let request = NavRequest {
		target: &target,
		workspace: Some(&origin),
		new_window: true,
		window_focused: true,
	};
	for _ in 0..EXTERNAL_BURST {
		assert!(matches!(guard.decide(request, 0), NavDecision::OpenExternal(_)));
	}
	assert_eq!(guard.decide(request, 0), NavDecision::Cancel);
	assert!(matches!(
		guard.decide(request, EXTERNAL_REFILL_MS),
		NavDecision::OpenExternal(_)
	));
}

#[test]
fn an_expected_navigation_is_allowed_one_time() {
	let mut guard = NavGuard::new();
	let target = url("https://a.example.com/");
	let request = NavRequest {
		target: &target,
		workspace: None,
		new_window: false,
		window_focused: false,
	};
	assert_eq!(guard.decide(request, 0), NavDecision::Cancel);
	guard.expect(target.clone());
	assert_eq!(guard.decide(request, 0), NavDecision::Allow);
	assert_eq!(guard.decide(request, 0), NavDecision::Cancel);
}

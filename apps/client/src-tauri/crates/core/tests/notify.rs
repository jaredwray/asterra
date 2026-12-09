use asterra_client_core::notify::{BURST, Notifier, NotifyDecision, NotifyInput, REFILL_MS, TAG_WINDOW_MS};

fn input(tag: &str) -> NotifyInput {
	NotifyInput {
		tag: tag.into(),
		title: "Ana".into(),
		body: "Lunch at noon?".into(),
		path: "/chat/rm_a/7".into(),
	}
}

fn show(decision: NotifyDecision) -> (i32, String, String, String) {
	match decision {
		NotifyDecision::Show { id, title, body, path } => (id, title, body, path),
		other => panic!("expected Show, got {other:?}"),
	}
}

#[test]
fn the_title_starts_with_the_workspace_name() {
	let mut notifier = Notifier::new();
	let (_, title, body, path) = show(notifier.decide("w1", "Work", &input("m1"), false, 0));
	assert_eq!(title, "Work: Ana");
	assert_eq!(body, "Lunch at noon?");
	assert_eq!(path, "/chat/rm_a/7");
	let (_, title, _, _) = show(notifier.decide("w2", "b.example.com", &input("m1"), false, 0));
	assert_eq!(title, "b.example.com: Ana");
}

#[test]
fn locked_shows_only_a_generic_text() {
	let mut notifier = Notifier::new();
	let (_, title, body, path) = show(notifier.decide("w1", "Work", &input("m1"), true, 0));
	assert_eq!(title, "Work: New notification");
	assert_eq!(body, "");
	assert_eq!(
		path, "/chat/rm_a/7",
		"a click still opens the lock screen first, then the path"
	);
}

#[test]
fn text_is_cut_and_cleaned() {
	let mut notifier = Notifier::new();
	let long = NotifyInput {
		tag: "t".into(),
		title: format!("A\u{0007}B\n{}", "x".repeat(200)),
		body: "y".repeat(500),
		path: "/calendar/week/2026-12-06".into(),
	};
	let (_, title, body, _) = show(notifier.decide("w1", "Work", &long, false, 0));
	assert!(title.starts_with("Work: A B "), "{title}");
	assert!(!title.contains('\u{0007}'));
	assert_eq!(title.chars().count(), "Work: ".len() + 80);
	assert!(title.ends_with('…'));
	assert_eq!(body.chars().count(), 200);
}

#[test]
fn an_invalid_path_tag_or_title_is_refused() {
	let mut notifier = Notifier::new();
	let mut bad = input("t");
	bad.path = "https://evil.example/".into();
	assert_eq!(
		notifier.decide("w1", "Work", &bad, false, 0),
		NotifyDecision::Invalid { reason: "path" }
	);
	let mut bad = input("");
	assert_eq!(
		notifier.decide("w1", "Work", &bad, false, 0),
		NotifyDecision::Invalid { reason: "tag" }
	);
	bad = input(&"t".repeat(129));
	assert_eq!(
		notifier.decide("w1", "Work", &bad, false, 0),
		NotifyDecision::Invalid { reason: "tag" }
	);
	bad = input("t");
	bad.title = " \n ".into();
	assert_eq!(
		notifier.decide("w1", "Work", &bad, false, 0),
		NotifyDecision::Invalid { reason: "title" }
	);
}

#[test]
fn each_workspace_has_its_own_rate_limit() {
	let mut notifier = Notifier::new();
	for i in 0..BURST {
		show(notifier.decide("w1", "Work", &input(&format!("m{i}")), false, 0));
	}
	assert_eq!(
		notifier.decide("w1", "Work", &input("over"), false, 0),
		NotifyDecision::RateLimited
	);
	show(notifier.decide("w2", "Other", &input("over"), false, 0));
	assert_eq!(
		notifier.decide("w1", "Work", &input("over"), false, REFILL_MS - 1),
		NotifyDecision::RateLimited
	);
	show(notifier.decide("w1", "Work", &input("over"), false, REFILL_MS));
}

#[test]
fn the_same_tag_shows_one_time_in_the_window() {
	let mut notifier = Notifier::new();
	let (id, _, _, _) = show(notifier.decide("w1", "Work", &input("m1"), false, 0));
	assert_eq!(
		notifier.decide("w1", "Work", &input("m1"), false, 1000),
		NotifyDecision::Duplicate
	);
	let (again, _, _, _) = show(notifier.decide("w1", "Work", &input("m1"), false, TAG_WINDOW_MS));
	assert_eq!(
		id, again,
		"the same tag gets the same id, so it replaces the first notification"
	);
	let (other, _, _, _) = show(notifier.decide("w2", "Work", &input("m1"), false, 0));
	assert_ne!(id, other);
}

#[test]
fn a_click_finds_the_workspace_and_the_path() {
	let mut notifier = Notifier::new();
	let (id, _, _, _) = show(notifier.decide("w1", "Work", &input("m1"), false, 0));
	assert_eq!(notifier.target(id), Some(("w1", "/chat/rm_a/7")));
	notifier.forget("w1");
	assert_eq!(notifier.target(id), None);
}

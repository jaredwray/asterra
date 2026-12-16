use asterra_client_core::reach::{GRACE_MS, PROBE_WAIT_MS, Reach, ReachDecision};

// The rule that selects the "Cannot reach <workspace>" screen. A ready page shows: the saved app of offline mode
// makes the page ready with no network. A probe that answered shows. A failed probe with no ready page after the
// grace time selects the screen.

const WS: &str = "0123456789abcdef";
const T0: u64 = 1_000_000;

#[test]
fn the_rule_selects_the_cannot_reach_screen_only_after_a_failed_probe_and_no_ready_page() {
	enum Step {
		Ready,
		Probe(bool),
	}
	let cases: [(&str, &[Step], u64, ReachDecision); 7] = [
		("no signal yet", &[], 0, ReachDecision::Wait(PROBE_WAIT_MS)),
		(
			"no probe result after the grace",
			&[],
			GRACE_MS + 1,
			ReachDecision::Wait(PROBE_WAIT_MS),
		),
		(
			"the server answered",
			&[Step::Probe(true)],
			GRACE_MS + 1,
			ReachDecision::Show,
		),
		(
			"a failed probe in the grace",
			&[Step::Probe(false)],
			1_000,
			ReachDecision::Wait(GRACE_MS - 1_000),
		),
		(
			"a failed probe after the grace",
			&[Step::Probe(false)],
			GRACE_MS,
			ReachDecision::CannotReach,
		),
		(
			"the saved app made the page ready",
			&[Step::Probe(false), Step::Ready],
			GRACE_MS,
			ReachDecision::Show,
		),
		("ready before the probe", &[Step::Ready], 0, ReachDecision::Show),
	];
	for (name, steps, after, expected) in cases {
		let mut reach = Reach::default();
		let token = reach.on_asked(WS, T0);
		for step in steps {
			match step {
				Step::Ready => reach.on_ready(WS),
				Step::Probe(answered) => reach.on_probe(WS, token, *answered),
			}
		}
		assert_eq!(reach.decide(WS, token, T0 + after), expected, "{name}");
	}
}

#[test]
fn a_new_load_resets_the_signals_and_a_ready_page_after_the_screen_shows() {
	let mut reach = Reach::default();
	assert_eq!(reach.decide(WS, 1, T0), ReachDecision::Show);
	let first = reach.on_asked(WS, T0);
	reach.on_probe(WS, first, false);
	assert_eq!(reach.decide(WS, first, T0 + GRACE_MS), ReachDecision::CannotReach);
	assert!(reach.not_ready(WS));
	// "Try again" starts a new load: the old failed probe stops applying, and the watch of the old load stops.
	let second = reach.on_asked(WS, T0 + 10_000);
	assert_ne!(first, second);
	reach.on_probe(WS, first, false);
	assert_eq!(reach.decide(WS, first, T0 + 20_000), ReachDecision::Show);
	assert_eq!(
		reach.decide(WS, second, T0 + 10_000 + GRACE_MS),
		ReachDecision::Wait(PROBE_WAIT_MS)
	);
	reach.on_ready(WS);
	assert_eq!(reach.decide(WS, second, T0 + 20_000), ReachDecision::Show);
	assert!(!reach.not_ready(WS));
	// A signal for a workspace with no load, and a removed workspace, change nothing.
	reach.on_ready("fedcba9876543210");
	reach.forget(WS);
	assert_eq!(reach.decide(WS, second, T0), ReachDecision::Show);
	assert!(!reach.not_ready(WS));
}

#[test]
fn a_load_that_the_app_asked_for_has_one_watch_with_or_without_a_report_of_its_start() {
	// `WKWebView` reports no start of a load that got no answer. The watch from the ask selects the screen, and
	// "Try again" finds a load that is not ready.
	let mut reach = Reach::default();
	let asked = reach.on_asked(WS, T0);
	assert!(reach.not_ready(WS));
	reach.on_probe(WS, asked, false);
	assert_eq!(reach.decide(WS, asked, T0 + GRACE_MS), ReachDecision::CannotReach);

	// The other webviews report the start. That report is the same load: no new token, and the watch continues.
	let asked = reach.on_asked(WS, T0);
	assert_eq!(reach.on_started(WS, T0 + 100), None);
	reach.on_probe(WS, asked, false);
	assert_eq!(reach.decide(WS, asked, T0 + GRACE_MS), ReachDecision::CannotReach);

	// A second report is a new load, for example a reload that the page does. The old watch stops.
	let reload = reach.on_started(WS, T0 + 5_000).expect("a new load");
	assert_ne!(reload, asked);
	assert_eq!(reach.decide(WS, asked, T0 + 60_000), ReachDecision::Show);
	assert_eq!(reach.decide(WS, reload, T0 + 5_000), ReachDecision::Wait(PROBE_WAIT_MS));

	// A report after a ready page is a new load too, also when the report of the ask did not come.
	let asked = reach.on_asked(WS, T0 + 10_000);
	reach.on_ready(WS);
	let next = reach.on_started(WS, T0 + 20_000).expect("a new load");
	assert_ne!(next, asked);
	assert!(reach.not_ready(WS));

	// A report with no ask starts a watch.
	assert!(reach.on_started("fedcba9876543210", T0).is_some());
}

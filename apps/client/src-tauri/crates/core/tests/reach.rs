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
		let token = reach.on_started(WS, T0);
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
	let first = reach.on_started(WS, T0);
	reach.on_probe(WS, first, false);
	assert_eq!(reach.decide(WS, first, T0 + GRACE_MS), ReachDecision::CannotReach);
	assert!(reach.not_ready(WS));
	// "Try again" starts a new load: the old failed probe stops applying, and the watch of the old load stops.
	let second = reach.on_started(WS, T0 + 10_000);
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

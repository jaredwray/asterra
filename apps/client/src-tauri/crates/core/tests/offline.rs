mod common;

use asterra_client_core::bridge::{BridgeError, Caller, Platform};
use asterra_client_core::offline::{
	MAX_UNTIL_AHEAD_MS, OfflineAnswer, OfflineError, OfflineStore, OfflineTarget, authorize_offline,
};
use asterra_client_core::origin::parse_typed_host;
use asterra_client_core::store::Store;
use asterra_client_core::well_known::Verified;
use url::Url;

// The choice and the key of offline mode (`apps/client/README.md` › Offline mode, phase 4 tests).

const WS: &str = "0123456789abcdef";
const ADA: &str = "prn_01HZY3KQ7V8W9X0A1B2C3D4E5F";
const BOB: &str = "prn_01HZY3KQ7V8W9X0A1B2C3D4E5G";
const DAY: u64 = 24 * 60 * 60 * 1000;
const NOW: u64 = 1_800_000_000_000;

/// A call of an offline command: the platform, the label, the top URL, the lock and the expected result.
type GuardCase<'a> = (Platform, &'a str, &'a str, bool, Result<(), BridgeError>);

fn key_of(answer: &OfflineAnswer) -> Option<&str> {
	match answer {
		OfflineAnswer::On { key, .. } | OfflineAnswer::Closing { key, .. } => Some(key),
		OfflineAnswer::Off => None,
	}
}

fn set(store: &mut OfflineStore, principal: &str, target: OfflineTarget, now: u64) -> OfflineAnswer {
	store.set(WS, principal, target, now + DAY, now).unwrap().0
}

#[test]
fn on_makes_a_new_key_and_a_different_principal_gets_a_different_key() {
	let mut store = OfflineStore::default();
	assert_eq!(store.get(WS, NOW).0, OfflineAnswer::Off);
	let first = set(&mut store, ADA, OfflineTarget::On, NOW);
	let OfflineAnswer::On { principal_id, key } = &first else {
		panic!("{first:?}")
	};
	assert_eq!(principal_id, ADA);
	assert_eq!(key.len(), 44);
	// A different person on the same workspace: the key of the first person is gone.
	let second = set(&mut store, BOB, OfflineTarget::On, NOW);
	assert!(matches!(&second, OfflineAnswer::On { principal_id, .. } if principal_id == BOB));
	assert_ne!(key_of(&second), key_of(&first));
	// A second workspace gets its own key.
	let other = store
		.set("fedcba9876543210", ADA, OfflineTarget::On, NOW + DAY, NOW)
		.unwrap()
		.0;
	assert_ne!(key_of(&other), key_of(&first));
}

#[test]
fn closing_keeps_the_key_and_on_for_the_same_principal_gives_the_same_key_again() {
	let mut store = OfflineStore::default();
	let on = set(&mut store, ADA, OfflineTarget::On, NOW);
	let closing = set(&mut store, ADA, OfflineTarget::Closing, NOW + 1);
	assert!(matches!(closing, OfflineAnswer::Closing { .. }));
	assert_eq!(key_of(&closing), key_of(&on));
	let again = set(&mut store, ADA, OfflineTarget::On, NOW + 2);
	assert!(matches!(again, OfflineAnswer::On { .. }));
	assert_eq!(key_of(&again), key_of(&on));
	// There is no key to keep for a different principal.
	assert_eq!(
		set(&mut store, BOB, OfflineTarget::Closing, NOW + 3),
		OfflineAnswer::Off
	);
	assert_eq!(store.get(WS, NOW + 3).0, OfflineAnswer::Off);
}

#[test]
fn off_deletes_the_principal_and_the_key_for_each_principal() {
	let mut store = OfflineStore::default();
	let on = set(&mut store, ADA, OfflineTarget::On, NOW);
	assert_eq!(set(&mut store, BOB, OfflineTarget::Off, NOW), OfflineAnswer::Off);
	assert_eq!(store.get(WS, NOW).0, OfflineAnswer::Off);
	// A new `on` gets a new key: the old records stay unreadable.
	assert_ne!(key_of(&set(&mut store, ADA, OfflineTarget::On, NOW)), key_of(&on));
}

#[test]
fn get_takes_no_principal_and_gives_the_principal_and_the_key() {
	let mut store = OfflineStore::default();
	let on = set(&mut store, ADA, OfflineTarget::On, NOW);
	let (answer, _) = store.get(WS, NOW + 10);
	assert_eq!(answer, on);
	assert_eq!(store.get("fedcba9876543210", NOW).0, OfflineAnswer::Off);
}

#[test]
fn after_the_end_the_state_is_off_also_after_the_clock_goes_back() {
	let mut store = OfflineStore::default();
	let on = store.set(WS, ADA, OfflineTarget::On, NOW + DAY, NOW).unwrap().0;
	// The clock jumps past the end, then goes back. The core keeps the highest time.
	let (answer, changed) = store.get(WS, NOW + DAY);
	assert_eq!(answer, OfflineAnswer::Off);
	assert!(changed);
	assert_eq!(store.get(WS, NOW).0, OfflineAnswer::Off);
	// An end that is not after the highest time gives `off`, with the clock that went back.
	assert_eq!(
		store.set(WS, ADA, OfflineTarget::On, NOW + DAY, NOW).unwrap().0,
		OfflineAnswer::Off
	);
	// A new end gives a new key.
	let again = store.set(WS, ADA, OfflineTarget::On, NOW + 2 * DAY, NOW).unwrap().0;
	assert_ne!(key_of(&again), key_of(&on));
	// The tick deletes an ended key also when no page asks.
	assert!(store.tick(NOW + 2 * DAY));
	assert_eq!(store.get(WS, NOW).0, OfflineAnswer::Off);
}

#[test]
fn the_core_cuts_an_end_that_is_more_than_30_days_ahead() {
	let mut store = OfflineStore::default();
	store.set(WS, ADA, OfflineTarget::On, u64::MAX, NOW).unwrap();
	assert!(matches!(
		store.get(WS, NOW + MAX_UNTIL_AHEAD_MS - 1).0,
		OfflineAnswer::On { .. }
	));
	assert_eq!(store.get(WS, NOW + MAX_UNTIL_AHEAD_MS).0, OfflineAnswer::Off);
}

#[test]
fn set_refuses_a_principal_id_that_is_not_valid() {
	let mut store = OfflineStore::default();
	let long = "p".repeat(129);
	for bad in ["", "a b", "a/b", "ä", long.as_str()] {
		assert_eq!(
			store.set(WS, bad, OfflineTarget::On, NOW + DAY, NOW).unwrap_err(),
			OfflineError::Principal,
			"{bad}"
		);
	}
	assert!(
		store
			.set(WS, &"p".repeat(128), OfflineTarget::On, NOW + DAY, NOW)
			.is_ok()
	);
}

fn workspaces() -> (Store, String) {
	let mut store = Store::default();
	let verified = Verified {
		origin: parse_typed_host("a.example.com", false).unwrap(),
		typed_host: "a.example.com".into(),
		final_host: "a.example.com".into(),
		needs_confirm: false,
		native_bridge: 1,
	};
	let id = store.add(&verified, None, 1).unwrap().id.clone();
	(store, id)
}

#[test]
fn both_commands_refuse_a_locked_app_a_different_origin_and_an_origin_that_is_not_saved() {
	let (store, id) = workspaces();
	let label = format!("ws-{id}");
	let cases: [GuardCase; 6] = [
		(Platform::Desktop, &label, "https://a.example.com/mail", false, Ok(())),
		(
			Platform::Desktop,
			&label,
			"https://a.example.com/mail",
			true,
			Err(BridgeError::Locked),
		),
		(
			Platform::Desktop,
			&label,
			"https://b.example.com/",
			false,
			Err(BridgeError::WrongOrigin),
		),
		(
			Platform::Desktop,
			"main",
			"https://a.example.com/",
			false,
			Err(BridgeError::UnknownWorkspace),
		),
		(Platform::Mobile, "main", "https://a.example.com/", false, Ok(())),
		(
			Platform::Mobile,
			"main",
			"https://c.example.com/",
			false,
			Err(BridgeError::UnknownWorkspace),
		),
	];
	for (platform, webview_label, top, locked, expected) in cases {
		let top_url = Url::parse(top).unwrap();
		let result = authorize_offline(
			&store,
			platform,
			Caller {
				webview_label,
				top_url: &top_url,
			},
			locked,
		)
		.map(|workspace| assert_eq!(workspace.id, id));
		assert_eq!(result, expected, "{platform:?} {webview_label} {top} {locked}");
	}
}

#[test]
fn the_removal_of_a_workspace_deletes_its_choice_and_its_key() {
	let (mut workspaces, id) = workspaces();
	let mut store = OfflineStore::default();
	store.set(&id, ADA, OfflineTarget::On, NOW + DAY, NOW).unwrap();
	store.set(WS, ADA, OfflineTarget::On, NOW + DAY, NOW).unwrap();
	assert!(store.forget(&id));
	assert!(!store.forget(&id));
	assert_eq!(store.get(&id, NOW).0, OfflineAnswer::Off);
	// An entry of a workspace that the store does not have goes at the start.
	workspaces.remove(&id).unwrap();
	assert!(store.retain_known(&workspaces));
	assert_eq!(store.get(WS, NOW).0, OfflineAnswer::Off);
}

fn temp_path() -> std::path::PathBuf {
	let dir = std::env::temp_dir().join(format!(
		"asterra-offline-{}",
		asterra_client_core::random::random_hex(4)
	));
	std::fs::create_dir_all(&dir).unwrap();
	dir.join("offline.json")
}

#[test]
fn the_file_keeps_the_keys_and_the_highest_time_and_a_damaged_file_reads_empty() {
	let path = temp_path();
	assert_eq!(OfflineStore::load(&path), OfflineStore::default());
	let mut store = OfflineStore::default();
	let on = set(&mut store, ADA, OfflineTarget::On, NOW);
	store.tick(NOW + 10);
	store.save(&path).unwrap();
	#[cfg(unix)]
	{
		use std::os::unix::fs::PermissionsExt as _;
		assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
	}
	let mut loaded = OfflineStore::load(&path);
	assert_eq!(loaded, store);
	// The highest time comes back from the file, so a clock that went back does not move the end.
	assert!(!loaded.tick(NOW));
	assert_eq!(loaded.get(WS, NOW).0, on);

	for damaged in [
		"not json",
		r#"{"v":2,"high_ms":0,"entries":{}}"#,
		r#"{"v":1,"high_ms":0}"#,
	] {
		std::fs::write(&path, damaged).unwrap();
		assert_eq!(OfflineStore::load(&path), OfflineStore::default(), "{damaged}");
	}
	// An entry with a key that is not 32 bytes is dropped.
	std::fs::write(
		&path,
		format!(
			r#"{{"v":1,"high_ms":0,"entries":{{"{WS}":{{"principal_id":"{ADA}","state":"on","key":"AAAA","until_ms":{}}}}}}}"#,
			NOW + DAY
		),
	)
	.unwrap();
	assert_eq!(OfflineStore::load(&path).get(WS, NOW).0, OfflineAnswer::Off);
}

#[test]
fn each_answer_has_a_shape_of_the_shared_fixture() {
	let vectors = common::fixture("native-offline.json");
	let valid = vectors["valid"].as_array().unwrap();
	let mut store = OfflineStore::default();
	let answers = [
		store.get(WS, NOW).0,
		set(&mut store, ADA, OfflineTarget::On, NOW),
		set(&mut store, ADA, OfflineTarget::Closing, NOW),
	];
	for (answer, sample) in answers.iter().zip(valid) {
		let json = serde_json::to_value(answer).unwrap();
		let keys = |value: &serde_json::Value| {
			let mut keys: Vec<String> = value.as_object().unwrap().keys().cloned().collect();
			keys.sort();
			keys
		};
		assert_eq!(keys(&json), keys(sample), "{json}");
		assert_eq!(json["state"], sample["state"]);
		if let Some(key) = json.get("key") {
			let key = key.as_str().unwrap();
			assert!(
				key.len() == 44 && key.ends_with('=') && !key[..43].contains('='),
				"{key}"
			);
		}
	}
}

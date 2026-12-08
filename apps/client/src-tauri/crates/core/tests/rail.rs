mod common;

use asterra_client_core::badge::Badges;
use asterra_client_core::bridge::{BridgeError, Platform};
use asterra_client_core::origin::parse_typed_host;
use asterra_client_core::rail::{Rail, SWITCH_BURST, SWITCH_REFILL_MS, SwitchDecision, SwitchRequest};
use asterra_client_core::random::is_lower_hex;
use asterra_client_core::store::Store;
use asterra_client_core::well_known::Verified;

/// A store with one workspace for each nickname (`None` keeps no nickname).
fn store(nicknames: &[Option<&str>]) -> (Store, Vec<String>) {
	let mut store = Store::default();
	let mut ids = Vec::new();
	for (index, nickname) in nicknames.iter().enumerate() {
		let host = format!("w{index}.example.com");
		let verified = Verified {
			origin: parse_typed_host(&host, false).unwrap(),
			typed_host: host.clone(),
			final_host: host,
			needs_confirm: false,
			native_bridge: 1,
		};
		let id = store.add(&verified, None, 1).unwrap().id.clone();
		store.rename(&id, *nickname).unwrap();
		ids.push(id);
	}
	(store, ids)
}

fn request(key: &str, now_ms: u64) -> SwitchRequest<'_> {
	SwitchRequest {
		key,
		platform: Platform::Desktop,
		locked: false,
		window_focused: true,
		now_ms,
	}
}

// packages/contracts parses the same answers (test/native-bridge.test.ts). An entry has only these fields, and a
// name is the nickname, never a hostname.
#[test]
fn the_list_matches_the_shared_vectors() {
	let vectors = common::fixture("native-workspaces.json");
	for case in vectors["cases"].as_array().unwrap() {
		let nicknames: Vec<Option<&str>> = case["nicknames"]
			.as_array()
			.unwrap()
			.iter()
			.map(|value| value.as_str())
			.collect();
		let (store, ids) = store(&nicknames);
		let mut badges = Badges::new();
		for (id, count) in ids.iter().zip(case["unread"].as_array().unwrap()) {
			badges.set(id, count.as_i64().unwrap());
		}
		let caller = store.by_id(&ids[case["caller"].as_u64().unwrap() as usize]).unwrap();
		let list = Rail::new()
			.list(&store, &badges, caller, Platform::Desktop, false)
			.unwrap();
		let mut answer = serde_json::to_value(&list).unwrap();
		let mut keys = Vec::new();
		for entry in answer["workspaces"].as_array_mut().unwrap() {
			let key = entry["key"].as_str().unwrap().to_owned();
			assert!(is_lower_hex(&key, 16), "{key}");
			keys.push(key);
			entry["key"] = "<key>".into();
		}
		keys.sort();
		keys.dedup();
		assert_eq!(keys.len(), ids.len(), "{}", case["name"]);
		assert_eq!(answer, case["answer"], "{}", case["name"]);
	}
}

#[test]
fn a_key_is_opaque_and_belongs_to_one_caller() {
	let (store, ids) = store(&[Some("A"), Some("B")]);
	let (a, b) = (store.by_id(&ids[0]).unwrap(), store.by_id(&ids[1]).unwrap());
	let badges = Badges::new();
	let mut rail = Rail::new();
	let of_a = rail.list(&store, &badges, a, Platform::Desktop, false).unwrap();
	let of_b = rail.list(&store, &badges, b, Platform::Desktop, false).unwrap();
	for entry in of_a.workspaces.iter().chain(&of_b.workspaces) {
		assert!(!ids.contains(&entry.key), "a key is not a store id");
	}
	assert_ne!(
		of_a.workspaces[1].key, of_b.workspaces[1].key,
		"each caller gets its own keys"
	);
	assert_eq!(
		rail.list(&store, &badges, a, Platform::Desktop, false).unwrap(),
		of_a,
		"the keys stay"
	);
	// The key that page A got for workspace B does nothing in page B. The same key from page A makes the switch.
	let a_to_b = &of_a.workspaces[1].key;
	assert_eq!(
		rail.switch(&store, b, request(a_to_b, 0)),
		Err(BridgeError::UnknownTarget)
	);
	assert_eq!(
		rail.switch(&store, a, request(a_to_b, 0)),
		Ok(SwitchDecision::Switch {
			workspace_id: ids[1].clone()
		})
	);
}

#[test]
fn the_list_refuses_a_locked_app_and_a_phone() {
	let (store, ids) = store(&[None]);
	let caller = store.by_id(&ids[0]).unwrap();
	let mut rail = Rail::new();
	let badges = Badges::new();
	assert_eq!(
		rail.list(&store, &badges, caller, Platform::Desktop, true),
		Err(BridgeError::Locked)
	);
	assert_eq!(
		rail.list(&store, &badges, caller, Platform::Mobile, false),
		Err(BridgeError::Unsupported)
	);
}

#[test]
fn the_switch_rules() {
	let (mut store, ids) = store(&[Some("A"), Some("B"), Some("C")]);
	let caller = store.by_id(&ids[0]).unwrap().clone();
	// Each case: the target (an index in the list, or None for a key that the app never gave), the change to the
	// request, and the decision. A fresh rail for each case, so the rate limit does not count (see the next test).
	type Change = fn(SwitchRequest<'_>) -> SwitchRequest<'_>;
	let cases: [(Option<usize>, Change, Result<SwitchDecision, BridgeError>); 8] = [
		(
			Some(1),
			|r| SwitchRequest {
				platform: Platform::Mobile,
				..r
			},
			Err(BridgeError::Unsupported),
		),
		(
			Some(1),
			|r| SwitchRequest { locked: true, ..r },
			Err(BridgeError::Locked),
		),
		(
			Some(1),
			|r| SwitchRequest {
				window_focused: false,
				..r
			},
			Err(BridgeError::NotFocused),
		),
		// The order of the checks: the lock and the focus come before the key. A page cannot test a key while the
		// app is locked or while its window does not have the focus.
		(None, |r| SwitchRequest { locked: true, ..r }, Err(BridgeError::Locked)),
		(
			None,
			|r| SwitchRequest {
				locked: true,
				window_focused: false,
				..r
			},
			Err(BridgeError::Locked),
		),
		(None, |r| r, Err(BridgeError::UnknownTarget)),
		(Some(0), |r| r, Ok(SwitchDecision::Stay)),
		(
			Some(1),
			|r| r,
			Ok(SwitchDecision::Switch {
				workspace_id: ids[1].clone(),
			}),
		),
	];
	for (index, (target, change, expected)) in cases.into_iter().enumerate() {
		let mut rail = Rail::new();
		let list = rail
			.list(&store, &Badges::new(), &caller, Platform::Desktop, false)
			.unwrap();
		let key = target.map_or("0123456789abcdef".to_owned(), |t| list.workspaces[t].key.clone());
		assert_eq!(
			rail.switch(&store, &caller, change(request(&key, 0))),
			expected,
			"case {index}"
		);
	}

	let mut rail = Rail::new();
	let list = rail
		.list(&store, &Badges::new(), &caller, Platform::Desktop, false)
		.unwrap();
	let (b, c) = (&list.workspaces[1].key, &list.workspaces[2].key);
	// A target that left the store is unknown, also before `forget`.
	store.remove(&ids[2]).unwrap();
	assert_eq!(
		rail.switch(&store, &caller, request(c, 0)),
		Err(BridgeError::UnknownTarget)
	);
	// After `forget`, the keys of a removed caller do nothing.
	rail.forget(&ids[0]);
	assert_eq!(
		rail.switch(&store, &caller, request(b, 0)),
		Err(BridgeError::UnknownTarget)
	);
}

#[test]
fn the_switch_has_a_rate_limit() {
	let (store, ids) = store(&[Some("A"), Some("B")]);
	let caller = store.by_id(&ids[0]).unwrap();
	let mut rail = Rail::new();
	let list = rail
		.list(&store, &Badges::new(), caller, Platform::Desktop, false)
		.unwrap();
	let key = &list.workspaces[1].key;
	for _ in 0..SWITCH_BURST {
		assert!(rail.switch(&store, caller, request(key, 0)).is_ok());
	}
	assert_eq!(
		rail.switch(&store, caller, request(key, 0)),
		Err(BridgeError::RateLimited)
	);
	assert!(rail.switch(&store, caller, request(key, SWITCH_REFILL_MS)).is_ok());
	assert_eq!(
		rail.switch(&store, caller, request(key, SWITCH_REFILL_MS)),
		Err(BridgeError::RateLimited)
	);

	// A wrong key also uses a token, so a page cannot try many keys. A refused call before the rate limit (here,
	// no focus) uses no token.
	let mut rail = Rail::new();
	let list = rail
		.list(&store, &Badges::new(), caller, Platform::Desktop, false)
		.unwrap();
	let key = &list.workspaces[1].key;
	let no_focus = SwitchRequest {
		window_focused: false,
		..request(key, 0)
	};
	assert_eq!(rail.switch(&store, caller, no_focus), Err(BridgeError::NotFocused));
	for _ in 0..SWITCH_BURST {
		assert_eq!(
			rail.switch(&store, caller, request("0123456789abcdef", 0)),
			Err(BridgeError::UnknownTarget)
		);
	}
	assert_eq!(
		rail.switch(&store, caller, request(key, 0)),
		Err(BridgeError::RateLimited)
	);
}

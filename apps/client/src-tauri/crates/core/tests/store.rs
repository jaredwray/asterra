use asterra_client_core::origin::parse_typed_host;
use asterra_client_core::store::{MAX_WORKSPACES, Settings, Store, StoreError};
use asterra_client_core::well_known::Verified;
use url::Url;

fn verified(host: &str) -> Verified {
	Verified {
		origin: parse_typed_host(host, true).unwrap(),
		typed_host: host.into(),
		final_host: host.into(),
		needs_confirm: false,
		native_bridge: 1,
	}
}

fn temp_path(name: &str) -> std::path::PathBuf {
	let dir = std::env::temp_dir().join(format!(
		"asterra-store-{name}-{}",
		asterra_client_core::random::random_hex(4)
	));
	std::fs::create_dir_all(&dir).unwrap();
	dir.join("workspaces.json")
}

#[test]
fn round_trip_keeps_order_nicknames_and_settings() {
	let path = temp_path("round");
	let mut store = Store::default();
	let a = store.add(&verified("a.example.com"), None, 1).unwrap().id.clone();
	let b = store.add(&verified("b.example.com"), None, 2).unwrap().id.clone();
	store.rename(&a, Some("  Work  ")).unwrap();
	store.reorder(&[b.clone(), a.clone()]).unwrap();
	store
		.set_settings(Settings {
			lock_enabled: true,
			lock_after_secs: 60,
			close_to_tray: false,
		})
		.unwrap();
	store.save(&path).unwrap();
	let loaded = Store::load(&path, false).unwrap();
	assert_eq!(loaded, store);
	assert_eq!(loaded.workspaces()[1].display_name(), "Work");
	assert_eq!(loaded.workspaces()[0].display_name(), "b.example.com");
	assert_eq!(loaded.by_label(&format!("ws-{b}")).unwrap().id, b);
	assert!(loaded.by_label(&b).is_none(), "a label needs the ws- prefix");
	assert_eq!(
		loaded
			.by_origin(&Url::parse("https://a.example.com/chat").unwrap())
			.unwrap()
			.id,
		a
	);
}

#[test]
fn each_workspace_gets_its_own_ids() {
	let mut store = Store::default();
	let a = store.add(&verified("a.example.com"), None, 1).unwrap().clone();
	let b = store.add(&verified("b.example.com"), None, 1).unwrap().clone();
	assert_ne!(a.id, b.id);
	assert_ne!(a.device_id, b.device_id);
	assert_ne!(a.profile, b.profile);
	assert_eq!(a.device_id.len(), 32);
	assert_eq!(a.label(), format!("ws-{}", a.id));
}

#[test]
fn add_refuses_a_duplicate_and_a_full_list() {
	let mut store = Store::default();
	store.add(&verified("a.example.com"), None, 1).unwrap();
	assert!(matches!(
		store.add(&verified("a.example.com"), None, 1),
		Err(StoreError::Duplicate)
	));
	for i in 1..MAX_WORKSPACES {
		store.add(&verified(&format!("w{i}.example.com")), None, 1).unwrap();
	}
	assert!(matches!(
		store.add(&verified("last.example.com"), None, 1),
		Err(StoreError::Full)
	));
}

#[test]
fn an_alias_needs_the_confirm_of_the_final_hostname() {
	let mut alias = verified("canonical.example.com");
	alias.typed_host = "alias.example.com".into();
	alias.needs_confirm = true;
	let mut store = Store::default();
	assert!(matches!(store.add(&alias, None, 1), Err(StoreError::NotConfirmed)));
	assert!(matches!(
		store.add(&alias, Some("alias.example.com"), 1),
		Err(StoreError::NotConfirmed)
	));
	let saved = store.add(&alias, Some("canonical.example.com"), 1).unwrap();
	assert_eq!(saved.origin.to_string(), "https://canonical.example.com");
}

#[test]
fn nickname_and_order_rules() {
	let mut store = Store::default();
	let a = store.add(&verified("a.example.com"), None, 1).unwrap().id.clone();
	let b = store.add(&verified("b.example.com"), None, 1).unwrap().id.clone();
	assert!(matches!(
		store.rename(&a, Some(&"x".repeat(41))),
		Err(StoreError::Nickname)
	));
	assert!(matches!(store.rename(&a, Some("a\nb")), Err(StoreError::Nickname)));
	store.rename(&a, Some("x")).unwrap();
	store.rename(&a, Some("   ")).unwrap();
	assert_eq!(store.by_id(&a).unwrap().nickname, None);
	assert!(matches!(
		store.reorder(std::slice::from_ref(&a)),
		Err(StoreError::Order)
	));
	assert!(matches!(store.reorder(&[a.clone(), a.clone()]), Err(StoreError::Order)));
	assert!(matches!(
		store.reorder(&[a.clone(), "0000000000000000".into()]),
		Err(StoreError::Order)
	));
	store.reorder(&[b.clone(), a.clone()]).unwrap();
	assert_eq!(store.workspaces()[0].id, b);
	let removed = store.remove(&b).unwrap();
	assert_eq!(removed.id, b);
	assert!(matches!(store.remove(&b), Err(StoreError::NotFound)));
}

#[test]
fn a_lock_timeout_must_be_a_choice() {
	let mut store = Store::default();
	let settings = Settings {
		lock_after_secs: 7,
		..Settings::default()
	};
	assert!(matches!(store.set_settings(settings), Err(StoreError::LockAfter)));
}

#[test]
fn an_unknown_version_is_an_error_and_the_file_stays() {
	let path = temp_path("version");
	std::fs::write(&path, r#"{"v":2,"workspaces":[]}"#).unwrap();
	assert!(matches!(Store::load(&path, false), Err(StoreError::Version)));
	assert_eq!(std::fs::read_to_string(&path).unwrap(), r#"{"v":2,"workspaces":[]}"#);
}

#[test]
fn a_missing_file_is_an_empty_store() {
	let path = temp_path("missing");
	assert_eq!(Store::load(&path, false).unwrap(), Store::default());
}

#[test]
fn a_release_build_drops_a_local_origin() {
	let path = temp_path("local");
	let mut store = Store::default();
	store.add(&verified("http://localhost:8787"), None, 1).unwrap();
	store.add(&verified("a.example.com"), None, 1).unwrap();
	store.save(&path).unwrap();
	assert_eq!(Store::load(&path, true).unwrap().workspaces().len(), 2);
	let release = Store::load(&path, false).unwrap();
	assert_eq!(release.workspaces().len(), 1);
	assert_eq!(release.workspaces()[0].origin.host(), "a.example.com");
}

// A save writes only the entries that the store read. So the store must refuse a file with an entry that it
// cannot keep. If it dropped the entry, the next save would delete it.
#[test]
fn a_file_with_a_bad_or_duplicate_entry_is_an_error_and_the_file_stays() {
	let entry = |id: &str, host: &str| {
		format!(
			r#"{{"id":"{id}","origin":"https://{host}","nickname":null,"device_id":"{zeros}","profile":"{zeros}","added_at":1}}"#,
			zeros = "0".repeat(32)
		)
	};
	let good = entry("0123456789abcdef", "b.example.com");
	let cases = [
		("bad-id", entry("zz", "a.example.com")),
		("same-id", entry("0123456789abcdef", "c.example.com")),
		("same-origin", entry("fedcba9876543210", "b.example.com")),
	];
	for (name, bad) in cases {
		let path = temp_path(name);
		let text = format!(r#"{{"v":1,"workspaces":[{good},{bad}]}}"#);
		std::fs::write(&path, &text).unwrap();
		assert!(matches!(Store::load(&path, false), Err(StoreError::Corrupt)), "{name}");
		assert_eq!(std::fs::read_to_string(&path).unwrap(), text, "{name}");
	}
}

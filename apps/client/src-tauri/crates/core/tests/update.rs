mod common;

use asterra_client_core::store::Store;
use asterra_client_core::update::{
	CHECK_INTERVAL_MS, Channel, FIRST_CHECK_DELAY_MS, InstallError, LATER_MS, Later, Offer, OfferError, RETRY_FIRST_MS,
	Version, check_due, check_offer, endpoint, install_gate, show_notice,
};
use base64::Engine as _;
use common::{fixture, strings};
use url::Url;

/// The text of a `.sig` file of the Tauri signer, as base64. An empty name gives no trusted comment. With a
/// version, the comment has the third field that `tauri signer sign --app-version` writes.
fn signature(file: &str, version: Option<&str>) -> String {
	let mut text = String::from("untrusted comment: signature from tauri secret key\nRUQAAAAAAAAAAAAA\n");
	if !file.is_empty() {
		let version = version
			.map(|version| format!("\tversion:{version}"))
			.unwrap_or_default();
		text.push_str(&format!(
			"trusted comment: timestamp:1765000000\tfile:{file}{version}\nAAAA\n"
		));
	}
	base64::engine::general_purpose::STANDARD.encode(text)
}

fn error_name(error: &OfferError) -> &'static str {
	match error {
		OfferError::Version => "Version",
		OfferError::NotHigher => "NotHigher",
		OfferError::Prerelease => "Prerelease",
		OfferError::Host => "Host",
		OfferError::Path => "Path",
		OfferError::Notes => "Notes",
		OfferError::Signature => "Signature",
	}
}

#[test]
fn each_offer_vector_gets_its_answer() {
	let vectors = fixture("update-vectors.json");
	let base = Url::parse(vectors["base"].as_str().unwrap()).unwrap();
	for case in vectors["offers"].as_array().unwrap() {
		let name = case["name"].as_str().unwrap();
		let offer = Offer {
			version: case["version"].as_str().unwrap().to_owned(),
			url: case["url"].as_str().unwrap().to_owned(),
			notes: Some(case["notes"].as_str().unwrap().to_owned()),
			signature: signature(case["signed_file"].as_str().unwrap(), case["signed_version"].as_str()),
		};
		let channel = if case["channel"] == "preview" {
			Channel::Preview
		} else {
			Channel::Stable
		};
		let result = check_offer(&offer, case["current"].as_str().unwrap(), channel, &base);
		let expected = case["error"].as_str();
		assert_eq!(result.as_ref().err().map(error_name), expected, "{name}");
	}
}

#[test]
fn an_offer_with_no_notes_or_a_bad_signature_text_is_refused() {
	let base = Url::parse("https://downloads.example.com").unwrap();
	let mut offer = Offer {
		version: "0.2.0".into(),
		url: "https://downloads.example.com/download/0.2.0/Asterra_0.2.0_linux_x86_64.deb".into(),
		notes: None,
		signature: signature("Asterra_0.2.0_linux_x86_64.deb", Some("0.2.0")),
	};
	assert_eq!(
		check_offer(&offer, "0.1.0", Channel::Stable, &base),
		Err(OfferError::Notes)
	);
	offer.notes = Some("https://github.com/jaredwray/asterra/releases/tag/client-v0.2.0".into());
	offer.signature = "not base64!".into();
	assert_eq!(
		check_offer(&offer, "0.1.0", Channel::Stable, &base),
		Err(OfferError::Signature)
	);
}

#[test]
fn versions_follow_the_semantic_order_and_bad_text_is_refused() {
	let vectors = fixture("update-vectors.json");
	let ascending = strings(&vectors["versions_ascending"]);
	for pair in ascending.windows(2) {
		let lower = Version::parse(&pair[0]).unwrap();
		let higher = Version::parse(&pair[1]).unwrap();
		assert!(lower < higher, "{} < {}", pair[0], pair[1]);
	}
	for text in strings(&vectors["invalid_versions"]) {
		assert!(Version::parse(&text).is_none(), "{text:?}");
	}
}

#[test]
fn the_endpoint_names_the_channel_and_the_bucket_and_keeps_the_tauri_values() {
	let base = Url::parse("https://downloads.example.com/ignored/path").unwrap();
	assert_eq!(
		endpoint(&base, Channel::Preview, 42),
		"https://downloads.example.com/download/update/preview/{{target}}/{{arch}}/{{bundle_type}}/{{current_version}}?b=42"
	);
	assert!(
		endpoint(&base, Channel::Stable, 250)
			.ends_with("/stable/{{target}}/{{arch}}/{{bundle_type}}/{{current_version}}?b=99")
	);
}

#[test]
fn later_hides_one_version_for_seven_days() {
	let later = Later::new("0.2.0", 1_000);
	assert!(!show_notice("0.2.0", Some(&later), 1_000));
	assert!(!show_notice("0.2.0", Some(&later), 1_000 + LATER_MS - 1));
	assert!(show_notice("0.2.0", Some(&later), 1_000 + LATER_MS));
	assert!(
		show_notice("0.3.0", Some(&later), 1_000),
		"a newer version shows at once"
	);
	assert!(show_notice("0.2.0", None, 1_000));
}

#[test]
fn the_schedule_checks_30_seconds_after_the_start_then_each_day_and_never_when_off() {
	let start = 10_000;
	assert!(!check_due(true, true, start, None, 0, start + FIRST_CHECK_DELAY_MS - 1));
	assert!(check_due(true, true, start, None, 0, start + FIRST_CHECK_DELAY_MS));
	let last = start + FIRST_CHECK_DELAY_MS;
	assert!(!check_due(
		true,
		true,
		start,
		Some(last),
		0,
		last + CHECK_INTERVAL_MS - 1
	));
	assert!(check_due(true, true, start, Some(last), 0, last + CHECK_INTERVAL_MS));
	// No public key or no update host in the build, or the checks are off: no request ever.
	assert!(!check_due(false, true, start, None, 0, u64::MAX));
	assert!(!check_due(true, false, start, Some(last), 0, u64::MAX));
	assert!(!check_due(true, false, start, Some(last), 3, u64::MAX));
}

// A laptop that starts with no network must not wait one day for its next check.
#[test]
fn a_failed_check_comes_again_after_15_minutes_then_doubles_up_to_one_day() {
	let last = 1_000_000;
	assert!(!check_due(true, true, 0, Some(last), 1, last + RETRY_FIRST_MS - 1));
	assert!(check_due(true, true, 0, Some(last), 1, last + RETRY_FIRST_MS));
	assert!(!check_due(true, true, 0, Some(last), 2, last + 2 * RETRY_FIRST_MS - 1));
	assert!(check_due(true, true, 0, Some(last), 2, last + 2 * RETRY_FIRST_MS));
	assert!(check_due(true, true, 0, Some(last), 4, last + 8 * RETRY_FIRST_MS));
	// The wait never becomes longer than the time between two good checks, also for a very large count.
	for failures in [8, 40, u32::MAX] {
		assert!(
			!check_due(true, true, 0, Some(last), failures, last + CHECK_INTERVAL_MS - 1),
			"{failures}"
		);
		assert!(
			check_due(true, true, 0, Some(last), failures, last + CHECK_INTERVAL_MS),
			"{failures}"
		);
	}
}

#[test]
fn an_install_needs_an_unlocked_app_and_an_offer() {
	assert_eq!(install_gate(true, true), Err(InstallError::Locked));
	assert_eq!(install_gate(false, false), Err(InstallError::NoUpdate));
	assert_eq!(install_gate(false, true), Ok(()));
}

#[test]
fn the_store_keeps_the_update_choices_and_one_bucket() {
	let path = std::env::temp_dir().join(format!("asterra-update-{}.json", std::process::id()));
	let mut store = Store::default();
	assert!(store.update_prefs().check, "the checks are on by default");
	assert_eq!(store.update_prefs().channel, Channel::Stable);
	let (bucket, changed) = store.ensure_update_bucket();
	assert!(changed && bucket < 100);
	assert_eq!(store.ensure_update_bucket(), (bucket, false));
	store.set_update_later(Some(Later::new("0.2.0", 5)));
	store.set_update_choice(false, Channel::Stable);
	assert!(store.update_prefs().later.is_some(), "the same channel keeps Later");
	store.set_update_choice(false, Channel::Preview);
	assert!(store.update_prefs().later.is_none(), "a new channel clears Later");
	store.save(&path).unwrap();
	let loaded = Store::load(&path, false).unwrap();
	assert_eq!(loaded, store);
	// A bucket out of range is dropped, and the rest of the file loads.
	let text = std::fs::read_to_string(&path)
		.unwrap()
		.replace(&format!("\"bucket\": {bucket}"), "\"bucket\": 250");
	std::fs::write(&path, text).unwrap();
	let mut loaded = Store::load(&path, false).unwrap();
	assert_eq!(loaded.update_prefs().bucket, None);
	assert!(loaded.ensure_update_bucket().1);
	// A file of an earlier version of the app has no update part: it loads with the defaults.
	std::fs::write(&path, r#"{"v":1,"workspaces":[]}"#).unwrap();
	assert!(Store::load(&path, false).unwrap().update_prefs().check);
	let _ = std::fs::remove_file(&path);
}

mod common;

use asterra_client_core::deeplink::is_valid;

#[test]
fn shared_vectors() {
	let vectors = common::fixture("deep-link-paths.json");
	for path in common::strings(&vectors["valid"]) {
		assert!(is_valid(&path), "valid: {path:?}");
	}
	for path in common::strings(&vectors["invalid"]) {
		assert!(!is_valid(&path), "invalid: {path:?}");
	}
}

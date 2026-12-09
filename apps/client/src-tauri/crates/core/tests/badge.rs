use asterra_client_core::badge::{Badges, MAX_COUNT};

#[test]
fn the_badge_is_the_sum_of_the_workspaces() {
	let mut badges = Badges::new();
	assert_eq!(badges.set("a", 3), Some(3));
	assert!(badges.unread("a"));
	assert!(!badges.unread("b"));
	assert_eq!(badges.set("b", 4), Some(7));
	assert_eq!(badges.set("a", 0), Some(4));
	assert!(!badges.unread("a"));
	assert_eq!(badges.set("b", -5), None);
	assert_eq!(badges.set("a", i64::MAX), Some(MAX_COUNT));
	assert_eq!(badges.remove("a"), None);
}

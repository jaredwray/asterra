use asterra_client_core::lock::{Lock, LockError, LockState};

#[test]
fn an_enabled_lock_starts_locked_and_hides_content() {
	let mut lock = Lock::new(true, 300, true);
	assert_eq!(lock.state(), LockState::Locked);
	assert!(!lock.content_visible());
	lock.on_auth_result(false);
	assert_eq!(lock.state(), LockState::Locked);
	lock.on_auth_result(true);
	assert!(lock.content_visible());
}

#[test]
fn the_lock_returns_after_the_timeout_in_the_background() {
	let mut lock = Lock::new(true, 300, true);
	lock.on_auth_result(true);
	lock.on_background(1_000);
	lock.on_foreground(1_000 + 299_999);
	assert_eq!(lock.state(), LockState::Unlocked);
	lock.on_background(400_000);
	lock.on_foreground(400_000 + 300_000);
	assert_eq!(lock.state(), LockState::Locked);
}

#[test]
fn a_zero_timeout_locks_at_once() {
	let mut lock = Lock::new(true, 0, true);
	lock.on_auth_result(true);
	lock.on_background(5);
	assert_eq!(lock.state(), LockState::Locked);
}

#[test]
fn a_platform_without_a_lock_is_always_disabled() {
	let mut lock = Lock::new(true, 0, false);
	assert_eq!(lock.state(), LockState::Disabled);
	lock.on_background(0);
	lock.on_foreground(10_000_000);
	lock.lock_now();
	assert!(lock.content_visible());
	assert_eq!(lock.set_enabled(true, true), Err(LockError::Unsupported));
}

#[test]
fn a_change_of_the_setting_needs_authentication() {
	let mut lock = Lock::new(false, 300, true);
	assert_eq!(lock.set_enabled(true, false), Err(LockError::AuthRequired));
	assert_eq!(lock.state(), LockState::Disabled);
	lock.set_enabled(true, true).unwrap();
	lock.lock_now();
	assert_eq!(lock.state(), LockState::Locked);
	assert_eq!(lock.set_enabled(false, false), Err(LockError::AuthRequired));
	lock.set_enabled(false, true).unwrap();
	assert_eq!(lock.state(), LockState::Disabled);
}

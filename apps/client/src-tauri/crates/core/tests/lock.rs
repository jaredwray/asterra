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

// The system prompt of the unlock moves the app to the background. With the timeout 0, the foreground event
// after the prompt must not lock the app again.
#[test]
fn a_zero_timeout_does_not_lock_again_after_the_unlock_prompt() {
	let mut lock = Lock::new(true, 0, true);
	lock.on_background(5);
	lock.on_auth_result(true);
	lock.on_foreground(9);
	assert_eq!(lock.state(), LockState::Unlocked);
	// The same rule for the prompt that turns the lock on.
	let mut lock = Lock::new(false, 0, true);
	lock.on_background(5);
	lock.set_enabled(true, true).unwrap();
	lock.on_foreground(9);
	assert_eq!(lock.state(), LockState::Unlocked);
}

// A notification that arrives in the background shows its text while the lock is off. The timer of the app
// calls `on_deadline`, so the lock does not wait for the next foreground event.
#[test]
fn the_lock_applies_in_the_background_at_the_deadline() {
	let mut lock = Lock::new(true, 60, true);
	lock.on_auth_result(true);
	assert_eq!(lock.background_wait_ms(1_000), None, "the app is in the foreground");
	lock.on_background(1_000);
	assert_eq!(lock.background_wait_ms(21_000), Some(40_000));
	lock.on_deadline(60_999);
	assert_eq!(lock.state(), LockState::Unlocked);
	lock.on_deadline(61_000);
	assert_eq!(lock.state(), LockState::Locked);
	assert_eq!(lock.background_wait_ms(61_000), None, "the lock is already on");
	// A lock that is off has no deadline.
	let mut off = Lock::new(false, 60, true);
	off.on_background(0);
	off.on_deadline(10_000_000);
	assert_eq!(off.state(), LockState::Disabled);
}

// The saved setting decides. A device whose biometric is not available at start must not open the app: the
// device credential still unlocks it, and the person can turn the lock off.
#[test]
fn a_saved_lock_starts_locked_without_a_biometric() {
	let mut lock = Lock::new(true, 0, false);
	assert_eq!(lock.state(), LockState::Locked);
	assert!(!lock.content_visible());
	lock.on_auth_result(true);
	assert_eq!(lock.state(), LockState::Unlocked);
	lock.set_enabled(false, true).unwrap();
	assert_eq!(lock.state(), LockState::Disabled);
	assert_eq!(lock.set_enabled(true, true), Err(LockError::Unsupported));
}

#[test]
fn a_lock_that_is_off_stays_off() {
	let mut lock = Lock::new(false, 0, false);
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

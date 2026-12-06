//! The app lock: a privacy screen that asks for biometrics at start and after a time in the background.
//!
//! The lock does not encrypt the session cookie in the webview store. Linux has no lock.
//!
//! `supported` tells if the device has a biometric now. It controls only if the person can turn the lock on.
//! A lock that is on stays on when the biometric goes away: the device credential still unlocks the app.

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LockState {
	/// The lock is off, or the platform has no lock.
	Disabled,
	Locked,
	Unlocked,
}

/// The errors of a change of the lock setting.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum LockError {
	#[error("This device has no app lock.")]
	Unsupported,
	#[error("Authenticate to change the lock.")]
	AuthRequired,
}

#[derive(Debug, Clone)]
pub struct Lock {
	enabled: bool,
	supported: bool,
	after_ms: u64,
	state: LockState,
	background_since: Option<u64>,
}

impl Lock {
	/// A new lock at the start of the app. An enabled lock starts locked, also when `supported` is false.
	/// On a platform that has no lock, the caller passes `enabled = false`.
	pub fn new(enabled: bool, after_secs: u64, supported: bool) -> Self {
		Self {
			enabled,
			supported,
			after_ms: after_secs.saturating_mul(1000),
			state: if enabled {
				LockState::Locked
			} else {
				LockState::Disabled
			},
			background_since: None,
		}
	}

	pub fn state(&self) -> LockState {
		self.state
	}

	pub fn supported(&self) -> bool {
		self.supported
	}

	/// True when a workspace can show its content.
	pub fn content_visible(&self) -> bool {
		self.state != LockState::Locked
	}

	/// The app went to the background, or the last window was hidden.
	pub fn on_background(&mut self, now_ms: u64) {
		if self.background_since.is_none() {
			self.background_since = Some(now_ms);
		}
		if self.enabled && self.after_ms == 0 {
			self.state = LockState::Locked;
		}
	}

	/// The app came to the foreground. It locks when it was in the background for the timeout or longer.
	pub fn on_foreground(&mut self, now_ms: u64) {
		if let Some(since) = self.background_since.take()
			&& self.enabled
			&& now_ms.saturating_sub(since) >= self.after_ms
		{
			self.state = LockState::Locked;
		}
	}

	/// The time in milliseconds until the lock applies in the background. `None` when the app is not in the
	/// background, or when the lock is off or already on.
	pub fn background_wait_ms(&self, now_ms: u64) -> Option<u64> {
		let since = self.background_since?;
		if !self.enabled || self.state != LockState::Unlocked {
			return None;
		}
		Some(since.saturating_add(self.after_ms).saturating_sub(now_ms))
	}

	/// Locks when the app was in the background for the timeout or longer. A timer calls it, because
	/// [`Lock::on_foreground`] comes too late for a notification that arrives in the background.
	pub fn on_deadline(&mut self, now_ms: u64) {
		if self.background_wait_ms(now_ms) == Some(0) {
			self.state = LockState::Locked;
		}
	}

	/// The result of a biometric check while locked. The system prompt can move the app to the background, so
	/// a successful check also starts the background time again.
	pub fn on_auth_result(&mut self, ok: bool) {
		if ok && self.state == LockState::Locked {
			self.state = LockState::Unlocked;
			self.background_since = None;
		}
	}

	/// Locks now, for example from the tray menu.
	pub fn lock_now(&mut self) {
		if self.enabled {
			self.state = LockState::Locked;
		}
	}

	/// Turns the lock on or off. Both need a successful biometric check just before. Only a device with a
	/// biometric can turn the lock on. Each device can turn it off.
	pub fn set_enabled(&mut self, enabled: bool, auth_ok: bool) -> Result<(), LockError> {
		if enabled && !self.supported {
			return Err(LockError::Unsupported);
		}
		if !auth_ok {
			return Err(LockError::AuthRequired);
		}
		self.enabled = enabled;
		// The system prompt of the check can move the app to the background.
		self.background_since = None;
		self.state = if enabled {
			LockState::Unlocked
		} else {
			LockState::Disabled
		};
		Ok(())
	}

	/// Changes the timeout.
	pub fn set_after_secs(&mut self, after_secs: u64) {
		self.after_ms = after_secs.saturating_mul(1000);
	}
}

//! The app lock: a privacy screen that asks for biometrics at start and after a time in the background.
//!
//! The lock does not encrypt the session cookie in the webview store. Linux has no lock.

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
	/// A new lock at the start of the app. An enabled lock starts locked.
	pub fn new(enabled: bool, after_secs: u64, supported: bool) -> Self {
		let enabled = enabled && supported;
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

	/// The result of a biometric check while locked.
	pub fn on_auth_result(&mut self, ok: bool) {
		if ok && self.state == LockState::Locked {
			self.state = LockState::Unlocked;
		}
	}

	/// Locks now, for example from the tray menu.
	pub fn lock_now(&mut self) {
		if self.enabled {
			self.state = LockState::Locked;
		}
	}

	/// Turns the lock on or off. Both need a successful biometric check just before.
	pub fn set_enabled(&mut self, enabled: bool, auth_ok: bool) -> Result<(), LockError> {
		if !self.supported {
			return Err(LockError::Unsupported);
		}
		if !auth_ok {
			return Err(LockError::AuthRequired);
		}
		self.enabled = enabled;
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

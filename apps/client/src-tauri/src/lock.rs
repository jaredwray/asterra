//! The app lock: the biometric check of each platform, and what the app shows while it is locked.
//!
//! - macOS, iOS and Android: `tauri-plugin-biometric`.
//! - Windows: `tauri-plugin-biometry` (Windows Hello).
//! - Linux: no lock.
//!
//! The lock is a privacy screen. It does not encrypt the session cookie in the webview store.

use std::time::Duration;

use asterra_client_core::lock::LockState;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::state::{AppState, guard, now_ms};
use crate::windows;

/// The answer of `lock_status`, and the payload of the event `lock-changed`.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct LockStatus {
	pub state: LockState,
	pub supported: bool,
}

pub fn status<R: Runtime>(app: &AppHandle<R>) -> LockStatus {
	let state = app.state::<AppState>();
	let lock = guard(&state.lock);
	LockStatus {
		state: lock.state(),
		supported: lock.supported(),
	}
}

/// True on a platform that has an app lock. On a different platform, a saved lock setting does nothing: no
/// check can unlock the app there.
pub const PLATFORM_HAS_LOCK: bool = cfg!(any(
	target_os = "macos",
	target_os = "ios",
	target_os = "android",
	target_os = "windows"
));

/// True when the device has a biometric now. Only then the person can turn the lock on. A lock that is on does
/// not need it: `authenticate` also accepts the device credential.
pub fn supported<R: Runtime>(app: &AppHandle<R>) -> bool {
	#[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
	{
		use tauri_plugin_biometric::BiometricExt;
		app.biometric()
			.status()
			.map(|status| status.is_available)
			.unwrap_or(false)
	}
	#[cfg(target_os = "windows")]
	{
		use tauri_plugin_biometry::BiometryExt;
		app.biometry()
			.status()
			.map(|status| status.is_available)
			.unwrap_or(false)
	}
	#[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "android", target_os = "windows")))]
	{
		let _ = app;
		false
	}
}

/// Asks the operating system for a biometric or the device credential. The call blocks, so it runs on a
/// blocking thread.
pub async fn authenticate<R: Runtime>(app: &AppHandle<R>, reason: &str) -> bool {
	let app = app.clone();
	let reason = reason.to_owned();
	tauri::async_runtime::spawn_blocking(move || authenticate_blocking(&app, reason))
		.await
		.unwrap_or(false)
}

fn authenticate_blocking<R: Runtime>(app: &AppHandle<R>, reason: String) -> bool {
	#[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
	{
		use tauri_plugin_biometric::{AuthOptions, BiometricExt};
		let options = AuthOptions {
			allow_device_credential: true,
			title: Some("Unlock Asterra".into()),
			..Default::default()
		};
		app.biometric().authenticate(reason, options).is_ok()
	}
	#[cfg(target_os = "windows")]
	{
		use tauri_plugin_biometry::{AuthOptions, BiometryExt};
		let options = AuthOptions {
			allow_device_credential: Some(true),
			title: Some("Unlock Asterra".into()),
			..Default::default()
		};
		app.biometry().authenticate(reason, options).is_ok()
	}
	#[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "android", target_os = "windows")))]
	{
		let _ = (app, reason);
		false
	}
}

/// Applies the lock state to the windows, and tells the shell. Call it after each change of the lock.
pub fn apply<R: Runtime>(app: &AppHandle<R>) {
	use tauri_plugin_asterra_privacy::PrivacyExt;
	let status = status(app);
	// The cover of the app switcher is on while the lock is on (mobile).
	app.privacy().set_cover(status.state != LockState::Disabled);
	if status.state == LockState::Locked {
		windows::cover_all(app);
		// A notification with the sender and the text must not stay on the screen. The plugin removes a shown
		// notification on Linux and on a phone only. On macOS and Windows, this call does nothing.
		use tauri_plugin_notification::NotificationExt;
		let _ = app.notification().remove_all_active();
	}
	let _ = app.emit_to(asterra_client_core::bridge::SHELL_LABEL, "lock-changed", status);
	// After an unlock, each rail loads again. `status` read the state after its change, so this event is not
	// stopped. While the app is locked, `notify_rails` sends nothing.
	windows::notify_rails(app);
	// A page that started while the app was locked calls `offline.get()` again after this event.
	if status.state != LockState::Locked {
		windows::notify_unlock(app);
	}
}

/// The app went to the background: the last window lost the focus, or the phone left the app. A timer locks the
/// app at the end of the timeout, so a notification after that time shows no text.
pub fn on_background<R: Runtime>(app: &AppHandle<R>) {
	let state = app.state::<AppState>();
	let before = guard(&state.lock).state();
	guard(&state.lock).on_background(now_ms());
	if guard(&state.lock).state() != before {
		apply(app);
	}
	let handle = app.clone();
	tauri::async_runtime::spawn(async move {
		// The timer stops when the app comes to the foreground, or when the lock is on.
		while let Some(wait) = check_deadline(&handle) {
			tokio::time::sleep(Duration::from_millis(wait.max(1))).await;
		}
	});
}

/// Locks the app when it was in the background for the timeout or longer. Returns the time in milliseconds
/// until the lock applies, or `None` when no lock is due. The bridge calls it before it reads the lock state,
/// because the timer does not run while the computer sleeps.
pub fn check_deadline<R: Runtime>(app: &AppHandle<R>) -> Option<u64> {
	let state = app.state::<AppState>();
	let now = now_ms();
	let wait = guard(&state.lock).background_wait_ms(now)?;
	if wait > 0 {
		return Some(wait);
	}
	guard(&state.lock).on_deadline(now);
	apply(app);
	None
}

/// The app came to the foreground. When the lock applies now, the shell shows the lock screen.
pub fn on_foreground<R: Runtime>(app: &AppHandle<R>) {
	let state = app.state::<AppState>();
	// A key of offline mode can end while the computer sleeps, and the timer does not run then.
	state.tick_offline();
	let before = guard(&state.lock).state();
	guard(&state.lock).on_foreground(now_ms());
	if guard(&state.lock).state() != before {
		apply(app);
		// The lock hid each workspace window. The person is at the app, so show the lock screen.
		windows::show_shell(app);
	}
}

/// Locks now, from the tray or from the shell.
pub fn lock_now<R: Runtime>(app: &AppHandle<R>) {
	guard(&app.state::<AppState>().lock).lock_now();
	apply(app);
}

/// Unlocks after a biometric check. Then it opens the path of a notification that the person clicked while the
/// app was locked.
pub async fn unlock<R: Runtime>(app: &AppHandle<R>) -> LockStatus {
	if status(app).state != LockState::Locked {
		return status(app);
	}
	let ok = authenticate(app, "Unlock Asterra to see your workspaces.").await;
	let state = app.state::<AppState>();
	guard(&state.lock).on_auth_result(ok);
	apply(app);
	if ok {
		windows::uncover_all(app);
		let pending = guard(&state.pending_open).take();
		if let Some((workspace_id, path)) = pending {
			windows::open_path(app, &workspace_id, Some(&path));
		}
	}
	status(app)
}

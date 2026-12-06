//! The unread count on the app icon: the sum of all workspaces.
//!
//! - macOS and Linux (Unity launchers): the badge of the dock or the launcher.
//! - Windows: the taskbar has no number badge without an overlay image. The app shows no badge in phase 1.
//! - Mobile: push sets the badge in a later phase.

use tauri::{AppHandle, Runtime};

pub fn show<R: Runtime>(app: &AppHandle<R>, total: Option<i64>) {
	#[cfg(any(target_os = "macos", target_os = "linux"))]
	{
		use tauri::Manager;
		if let Some(window) = app.get_webview_window(asterra_client_core::bridge::SHELL_LABEL) {
			let _ = window.set_badge_count(total);
		}
	}
	#[cfg(not(any(target_os = "macos", target_os = "linux")))]
	let _ = (app, total);
}

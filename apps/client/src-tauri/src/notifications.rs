//! Desktop notifications. The core decides the text and the limits (`Notifier::decide`). A click opens the path
//! in its workspace, or the lock screen first while the app is locked.

use tauri::{AppHandle, Manager, Runtime};

use crate::state::{AppState, guard};
use crate::windows;

/// Shows one notification that the core accepted.
pub fn show<R: Runtime>(app: &AppHandle<R>, id: i32, title: &str, body: &str) -> bool {
	use tauri_plugin_notification::NotificationExt;
	let mut builder = app.notification().builder().id(id).title(title);
	if !body.is_empty() {
		builder = builder.body(body);
	}
	builder.show().is_ok()
}

/// Opens the target of a notification that the person clicked.
pub fn listen_clicks<R: Runtime>(app: &AppHandle<R>) {
	use tauri_plugin_notification::NotificationExt;
	let handle = app.clone();
	let _ = app.notification().on_action(move |action| {
		if action.action_id() != "tap" {
			return;
		}
		let Some(id) = action.notification().map(|notification| notification.id()) else {
			windows::show_shell(&handle);
			return;
		};
		let target = {
			let state = handle.state::<AppState>();
			let notifier = guard(&state.notifier);
			notifier
				.target(id)
				.map(|(workspace, path)| (workspace.to_owned(), path.to_owned()))
		};
		let opener = handle.clone();
		// The handler runs on a background thread. A window changes on the main thread.
		let _ = handle.run_on_main_thread(move || match target {
			Some((workspace, path)) => windows::open_path(&opener, &workspace, Some(&path)),
			None => windows::show_shell(&opener),
		});
	});
}

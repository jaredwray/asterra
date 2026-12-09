//! The shell commands. Only the shell window on an app URL can call them (`authorize_shell`). The capability file
//! `capabilities/shell.json` allows them for local URLs only.

use std::time::Instant;

use asterra_client_core::bridge::{BridgeError, Caller, authorize_shell};
use asterra_client_core::random::random_hex;
use asterra_client_core::store::{Settings, Workspace};
use asterra_client_core::update::Channel;
use asterra_client_core::well_known::verify_host;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Runtime, State, Webview};

use crate::lock::{self, LockStatus};
use crate::state::{AppState, CHECK_LIFETIME, guard, now_ms, platform_name};
use crate::windows;

pub(crate) fn shell_only<R: Runtime>(webview: &Webview<R>) -> Result<(), String> {
	let top_url = webview.url().map_err(|error| error.to_string())?;
	authorize_shell(
		Caller {
			webview_label: webview.label(),
			top_url: &top_url,
		},
		&windows::shell_origins(),
	)
	.map_err(|error| error.to_string())
}

/// Refuses a command that reads or changes the list or the settings while the app is locked. The shell shows
/// only the lock screen then. This check does not depend on the state that the shell has.
pub(crate) fn unlocked(state: &AppState) -> Result<(), String> {
	if guard(&state.lock).content_visible() {
		Ok(())
	} else {
		Err(BridgeError::Locked.to_string())
	}
}

/// A workspace as the shell shows it. The shell gets no `device_id` and no profile id.
#[derive(Serialize)]
pub struct WorkspaceView {
	id: String,
	origin: String,
	host: String,
	nickname: Option<String>,
	display_name: String,
}

impl From<&Workspace> for WorkspaceView {
	fn from(workspace: &Workspace) -> Self {
		Self {
			id: workspace.id.clone(),
			origin: workspace.origin.to_string(),
			host: workspace.origin.host().to_owned(),
			nickname: workspace.nickname.clone(),
			display_name: workspace.display_name().to_owned(),
		}
	}
}

fn views(state: &AppState) -> Vec<WorkspaceView> {
	guard(&state.store)
		.workspaces()
		.iter()
		.map(WorkspaceView::from)
		.collect()
}

#[tauri::command]
pub fn workspaces_list<R: Runtime>(
	webview: Webview<R>,
	state: State<'_, AppState>,
) -> Result<Vec<WorkspaceView>, String> {
	shell_only(&webview)?;
	unlocked(&state)?;
	if let Some(error) = &state.store_error {
		return Err(error.clone());
	}
	Ok(views(&state))
}

#[derive(Serialize)]
pub struct HostCheck {
	typed_host: String,
	final_host: String,
	needs_confirm: bool,
	token: String,
}

/// Checks a host with `/.well-known/asterra`. The answer names the check with a token. Nothing is saved yet.
#[tauri::command]
pub async fn workspace_check<R: Runtime>(
	webview: Webview<R>,
	state: State<'_, AppState>,
	host: String,
) -> Result<HostCheck, String> {
	shell_only(&webview)?;
	unlocked(&state)?;
	let verified = verify_host(&host, &state.http, state.allow_local_http)
		.await
		.map_err(|error| error.to_string())?;
	let token = random_hex(16);
	let mut checks = guard(&state.checks);
	checks.retain(|_, (_, at)| at.elapsed() < CHECK_LIFETIME);
	checks.insert(token.clone(), (verified.clone(), Instant::now()));
	Ok(HostCheck {
		typed_host: verified.typed_host,
		final_host: verified.final_host,
		needs_confirm: verified.needs_confirm,
		token,
	})
}

/// Saves a checked host. A host that moved needs `confirmed_host`: the final hostname, as the person confirmed it.
#[tauri::command]
pub fn workspace_add<R: Runtime>(
	app: AppHandle<R>,
	webview: Webview<R>,
	state: State<'_, AppState>,
	token: String,
	confirmed_host: Option<String>,
	nickname: Option<String>,
) -> Result<WorkspaceView, String> {
	shell_only(&webview)?;
	unlocked(&state)?;
	let verified = {
		let checks = guard(&state.checks);
		match checks.get(&token) {
			Some((verified, at)) if at.elapsed() < CHECK_LIFETIME => verified.clone(),
			_ => return Err("The check of this host expired. Check the host again.".into()),
		}
	};
	let added = {
		let mut store = guard(&state.store);
		let id = store
			.add(&verified, confirmed_host.as_deref(), now_ms())
			.map_err(|error| error.to_string())?
			.id
			.clone();
		if nickname.is_some()
			&& let Err(error) = store.rename(&id, nickname.as_deref())
		{
			let _ = store.remove(&id);
			return Err(error.to_string());
		}
		if let Err(error) = state.save(&store) {
			let _ = store.remove(&id);
			return Err(error);
		}
		store.by_id(&id).cloned().expect("the store has the new workspace")
	};
	guard(&state.checks).remove(&token);
	if state.platform == asterra_client_core::bridge::Platform::Mobile {
		windows::add_mobile_capabilities(&app);
	}
	windows::notify_rails(&app);
	Ok(WorkspaceView::from(&added))
}

#[tauri::command]
pub fn workspace_remove<R: Runtime>(
	app: AppHandle<R>,
	webview: Webview<R>,
	state: State<'_, AppState>,
	id: String,
) -> Result<(), String> {
	shell_only(&webview)?;
	unlocked(&state)?;
	let removed = {
		let mut store = guard(&state.store);
		let removed = store.remove(&id).map_err(|error| error.to_string())?;
		state.save(&store)?;
		removed
	};
	windows::delete_workspace_data(&app, &removed);
	let total = guard(&state.badges).remove(&removed.id);
	crate::badge::show(&app, total);
	windows::notify_rails(&app);
	Ok(())
}

#[tauri::command]
pub fn workspace_rename<R: Runtime>(
	app: AppHandle<R>,
	webview: Webview<R>,
	state: State<'_, AppState>,
	id: String,
	nickname: Option<String>,
) -> Result<WorkspaceView, String> {
	shell_only(&webview)?;
	unlocked(&state)?;
	let renamed = {
		let mut store = guard(&state.store);
		let renamed = store
			.rename(&id, nickname.as_deref())
			.map_err(|error| error.to_string())?
			.clone();
		state.save(&store)?;
		renamed
	};
	#[cfg(desktop)]
	{
		use tauri::Manager;
		if let Some(window) = app.get_webview_window(&renamed.label()) {
			let _ = window.set_title(renamed.display_name());
		}
	}
	windows::notify_rails(&app);
	Ok(WorkspaceView::from(&renamed))
}

#[tauri::command]
pub fn workspaces_reorder<R: Runtime>(
	app: AppHandle<R>,
	webview: Webview<R>,
	state: State<'_, AppState>,
	ids: Vec<String>,
) -> Result<Vec<WorkspaceView>, String> {
	shell_only(&webview)?;
	unlocked(&state)?;
	{
		let mut store = guard(&state.store);
		store.reorder(&ids).map_err(|error| error.to_string())?;
		state.save(&store)?;
	}
	windows::notify_rails(&app);
	Ok(views(&state))
}

/// Opens the window of a workspace. The command runs on a thread of the async runtime, not on the main thread:
/// it can create the window, and on Windows `WebviewWindowBuilder::build` deadlocks in a command that runs on the
/// main thread. The function has no `await`, so no lock stays across one.
#[tauri::command(async)]
pub fn workspace_open<R: Runtime>(
	app: AppHandle<R>,
	webview: Webview<R>,
	state: State<'_, AppState>,
	id: String,
) -> Result<(), String> {
	shell_only(&webview)?;
	if guard(&state.store).by_id(&id).is_none() {
		return Err("This workspace is not in the list.".into());
	}
	windows::open_path(&app, &id, None);
	Ok(())
}

/// The settings as the shell shows them. `start_at_login` lives in the operating system, not in the store.
#[derive(Serialize, Deserialize)]
pub struct SettingsView {
	lock_enabled: bool,
	lock_after_secs: u64,
	close_to_tray: bool,
	#[serde(default)]
	start_at_login: bool,
	/// The automatic update checks, and the update channel.
	update_check: bool,
	update_channel: Channel,
}

fn start_at_login<R: Runtime>(app: &AppHandle<R>) -> bool {
	#[cfg(desktop)]
	{
		use tauri_plugin_autostart::ManagerExt;
		app.autolaunch().is_enabled().unwrap_or(false)
	}
	#[cfg(mobile)]
	{
		let _ = app;
		false
	}
}

fn settings_view<R: Runtime>(app: &AppHandle<R>, state: &AppState) -> SettingsView {
	let (settings, update) = {
		let store = guard(&state.store);
		(store.settings().clone(), store.update_prefs().clone())
	};
	SettingsView {
		lock_enabled: settings.lock_enabled,
		lock_after_secs: settings.lock_after_secs,
		close_to_tray: settings.close_to_tray,
		start_at_login: start_at_login(app),
		update_check: update.check,
		update_channel: update.channel,
	}
}

#[tauri::command]
pub fn settings_get<R: Runtime>(
	app: AppHandle<R>,
	webview: Webview<R>,
	state: State<'_, AppState>,
) -> Result<SettingsView, String> {
	shell_only(&webview)?;
	unlocked(&state)?;
	Ok(settings_view(&app, &state))
}

/// Saves the settings. A change of the lock needs a biometric check first.
#[tauri::command]
pub async fn settings_set<R: Runtime>(
	app: AppHandle<R>,
	webview: Webview<R>,
	state: State<'_, AppState>,
	settings: SettingsView,
) -> Result<SettingsView, String> {
	shell_only(&webview)?;
	unlocked(&state)?;
	let next = Settings {
		lock_enabled: settings.lock_enabled,
		lock_after_secs: settings.lock_after_secs,
		close_to_tray: settings.close_to_tray,
	};
	let current = guard(&state.store).settings().clone();
	let lock_changes = next.lock_enabled != current.lock_enabled;
	if lock_changes {
		let ok = lock::authenticate(&app, "Confirm the change of the app lock.").await;
		// Check the change on a copy. The lock of the app changes only after the save.
		guard(&state.lock)
			.clone()
			.set_enabled(next.lock_enabled, ok)
			.map_err(|error| error.to_string())?;
	}
	let channel_changes;
	{
		let mut store = guard(&state.store);
		let update = store.update_prefs().clone();
		channel_changes = update.channel != settings.update_channel;
		store.set_settings(next.clone()).map_err(|error| error.to_string())?;
		store.set_update_choice(settings.update_check, settings.update_channel);
		if let Err(error) = state.save(&store) {
			// The change is not on disk, so the app keeps the old settings.
			let _ = store.set_settings(current);
			store.set_update_choice(update.check, update.channel);
			store.set_update_later(update.later);
			return Err(error);
		}
	}
	{
		let mut live = guard(&state.lock);
		if lock_changes {
			let _ = live.set_enabled(next.lock_enabled, true);
		}
		live.set_after_secs(next.lock_after_secs);
	}
	if lock_changes {
		// A path from a notification belongs to the lock state before this change.
		*guard(&state.pending_open) = None;
		// The system prompt can lock the app when the timeout is 0. Show the windows that this lock hid.
		windows::uncover_all(&app);
	}
	lock::apply(&app);
	if channel_changes {
		crate::update::channel_changed(&app);
	}
	#[cfg(desktop)]
	{
		use tauri_plugin_autostart::ManagerExt;
		if settings.start_at_login != start_at_login(&app) {
			let manager = app.autolaunch();
			let result = if settings.start_at_login {
				manager.enable()
			} else {
				manager.disable()
			};
			result.map_err(|_| "The app cannot change the start at sign-in.".to_owned())?;
		}
	}
	Ok(settings_view(&app, &state))
}

#[tauri::command]
pub fn lock_status<R: Runtime>(app: AppHandle<R>, webview: Webview<R>) -> Result<LockStatus, String> {
	shell_only(&webview)?;
	Ok(lock::status(&app))
}

#[tauri::command]
pub async fn lock_unlock<R: Runtime>(app: AppHandle<R>, webview: Webview<R>) -> Result<LockStatus, String> {
	shell_only(&webview)?;
	Ok(lock::unlock(&app).await)
}

#[tauri::command]
pub fn lock_now<R: Runtime>(app: AppHandle<R>, webview: Webview<R>) -> Result<LockStatus, String> {
	shell_only(&webview)?;
	lock::lock_now(&app);
	Ok(lock::status(&app))
}

#[derive(Serialize)]
pub struct AppInfo {
	version: String,
	platform: &'static str,
}

#[tauri::command]
pub fn app_info<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>) -> Result<AppInfo, String> {
	shell_only(&webview)?;
	Ok(AppInfo {
		version: state.version.clone(),
		platform: platform_name(),
	})
}

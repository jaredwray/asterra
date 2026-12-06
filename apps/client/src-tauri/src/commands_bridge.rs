//! The bridge commands of a workspace webview (`apps/client/README.md` › The bridge). Each command finds the
//! workspace from the calling webview (`authorize_bridge`), never from its arguments.

use asterra_client_core::bridge::{BridgeError, Caller, Platform, authorize_bridge};
use asterra_client_core::notify::{NotifyDecision, NotifyInput};
use asterra_client_core::store::Workspace;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Runtime, Webview};

use crate::state::{AppState, guard, now_ms, platform_name};
use crate::windows;

/// The workspace of the calling webview, or the reason to refuse the call.
fn caller_workspace<R: Runtime>(webview: &Webview<R>, state: &AppState) -> Result<Workspace, String> {
	let top_url = webview.url().map_err(|_| BridgeError::WrongOrigin.to_string())?;
	let store = guard(&state.store);
	authorize_bridge(
		&store,
		state.platform,
		Caller {
			webview_label: webview.label(),
			top_url: &top_url,
		},
	)
	.cloned()
	.map_err(|error| error.to_string())
}

#[derive(Serialize)]
pub struct NativeInfo {
	bridge: u32,
	version: String,
	platform: &'static str,
	locked: bool,
	device_id: String,
}

#[tauri::command]
pub fn bridge_info<R: Runtime>(
	app: AppHandle<R>,
	webview: Webview<R>,
	state: tauri::State<'_, AppState>,
) -> Result<NativeInfo, String> {
	let workspace = caller_workspace(&webview, &state)?;
	// The web app reads `locked` to decide if a notification shows text. The lock of the background can be due.
	crate::lock::check_deadline(&app);
	Ok(NativeInfo {
		bridge: 1,
		version: state.version.clone(),
		platform: platform_name(),
		locked: !guard(&state.lock).content_visible(),
		device_id: workspace.device_id,
	})
}

#[tauri::command]
pub fn bridge_set_badge<R: Runtime>(
	app: AppHandle<R>,
	webview: Webview<R>,
	state: tauri::State<'_, AppState>,
	count: i64,
) -> Result<(), String> {
	let workspace = caller_workspace(&webview, &state)?;
	let total = guard(&state.badges).set(&workspace.id, count);
	crate::badge::show(&app, total);
	Ok(())
}

#[derive(Serialize)]
pub struct NotifyResult {
	result: &'static str,
}

#[tauri::command]
pub fn bridge_notify<R: Runtime>(
	app: AppHandle<R>,
	webview: Webview<R>,
	state: tauri::State<'_, AppState>,
	input: NotifyInput,
) -> Result<NotifyResult, String> {
	let workspace = caller_workspace(&webview, &state)?;
	// A phone gets its notifications from push in a later phase.
	if state.platform == Platform::Mobile {
		return Ok(NotifyResult { result: "unsupported" });
	}
	crate::lock::check_deadline(&app);
	let locked = !guard(&state.lock).content_visible();
	let decision = guard(&state.notifier).decide(&workspace.id, workspace.display_name(), &input, locked, now_ms());
	let result = match decision {
		NotifyDecision::Show { id, title, body, .. } => {
			if crate::notifications::show(&app, id, &title, &body) {
				"show"
			} else {
				"unsupported"
			}
		}
		NotifyDecision::Duplicate => "duplicate",
		NotifyDecision::RateLimited => "rate_limited",
		NotifyDecision::Invalid { .. } => "invalid",
	};
	Ok(NotifyResult { result })
}

#[tauri::command]
pub fn bridge_show_workspaces<R: Runtime>(
	app: AppHandle<R>,
	webview: Webview<R>,
	state: tauri::State<'_, AppState>,
) -> Result<(), String> {
	caller_workspace(&webview, &state)?;
	windows::show_shell(&app);
	let _ = app.emit_to(asterra_client_core::bridge::SHELL_LABEL, "show-list", ());
	Ok(())
}

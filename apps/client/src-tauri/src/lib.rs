//! The Asterra app (`apps/client/README.md`). This crate is a thin adapter between Tauri and the rules in
//! `asterra-client-core`. CI builds it for each platform. The core has the tests.

mod badge;
mod commands_bridge;
mod commands_shell;
mod lock;
mod notifications;
mod state;
#[cfg(desktop)]
mod tray;
mod update;
mod windows;

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;

use asterra_client_core::badge::Badges;
use asterra_client_core::bridge::{Platform, SHELL_LABEL};
use asterra_client_core::fetch::ReqwestGet;
use asterra_client_core::lock::Lock;
use asterra_client_core::notify::Notifier;
use asterra_client_core::offline::OfflineStore;
use asterra_client_core::rail::Rail;
use asterra_client_core::reach::Reach;
use asterra_client_core::store::Store;
use tauri::{AppHandle, Manager, RunEvent, Runtime, WindowEvent};

use crate::state::{AppState, guard};

/// A focus change between two windows of the app is not a move to the background. The app waits this long.
const BACKGROUND_DELAY: Duration = Duration::from_millis(400);

/// The interval of the timer that deletes the ended keys of offline mode, also when no page runs.
const OFFLINE_TICK: Duration = Duration::from_secs(15 * 60);

/// The entry point of the app. On iOS and Android, the native app calls the symbols of `mobile_entry_point`.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
	let builder = tauri::Builder::default();
	// The second start of the app shows the first one. This plugin must be the first.
	#[cfg(desktop)]
	let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
		windows::show_shell(app);
	}));
	let builder = builder
		.plugin(tauri_plugin_notification::init())
		.plugin(tauri_plugin_opener::init())
		.plugin(tauri_plugin_asterra_privacy::init());
	#[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
	let builder = builder.plugin(tauri_plugin_biometric::init());
	#[cfg(target_os = "windows")]
	let builder = builder.plugin(tauri_plugin_biometry::init());
	#[cfg(desktop)]
	let builder = builder.plugin(tauri_plugin_autostart::init(
		tauri_plugin_autostart::MacosLauncher::LaunchAgent,
		None,
	));
	// Only a build with an update host and a public key has the updater (`update.rs`).
	#[cfg(desktop)]
	let builder = match update::plugin() {
		Some(plugin) => builder.plugin(plugin),
		None => builder,
	};
	builder
		.invoke_handler(tauri::generate_handler![
			commands_shell::workspaces_list,
			commands_shell::workspace_check,
			commands_shell::workspace_add,
			commands_shell::workspace_remove,
			commands_shell::workspace_rename,
			commands_shell::workspaces_reorder,
			commands_shell::workspace_open,
			commands_shell::settings_get,
			commands_shell::settings_set,
			commands_shell::lock_status,
			commands_shell::lock_unlock,
			commands_shell::lock_now,
			commands_shell::app_info,
			update::update_status,
			update::update_check,
			update::update_install,
			update::update_later,
			commands_bridge::bridge_info,
			commands_bridge::bridge_set_badge,
			commands_bridge::bridge_notify,
			commands_bridge::bridge_show_workspaces,
			commands_bridge::bridge_workspaces,
			commands_bridge::bridge_switch_workspace,
			commands_bridge::bridge_offline_get,
			commands_bridge::bridge_offline_set,
			commands_bridge::bridge_page_ready,
		])
		.setup(|app| {
			setup(app.handle())?;
			Ok(())
		})
		.build(tauri::generate_context!())
		.expect("the app could not start")
		.run(on_event);
}

fn setup<R: Runtime>(app: &AppHandle<R>) -> Result<(), Box<dyn std::error::Error>> {
	let data = app.path().app_data_dir()?;
	std::fs::create_dir_all(&data)?;
	let store_path = data.join("workspaces.json");
	let allow_local_http = cfg!(debug_assertions);
	// The app never writes over a file that it cannot read. The shell shows the reason.
	let (store, store_error) = match Store::load(&store_path, allow_local_http) {
		Ok(store) => (store, None),
		Err(error) => (Store::default(), Some(error.to_string())),
	};
	// The keys of offline mode are in a file of their own, in the local (not roaming) data folder. A missing or
	// damaged file reads as empty: each workspace is then `off`, and its saved records are not readable.
	let offline_path = app.path().app_local_data_dir()?.join("offline.json");
	let mut offline = OfflineStore::load(&offline_path);
	// An entry of a removed workspace goes, unless the app could not read the workspace list.
	let pruned = store_error.is_none() && offline.retain_known(&store);
	if offline.tick(crate::state::now_ms()) || pruned {
		let _ = offline.save(&offline_path);
	}
	let version = app.package_info().version.to_string();
	let platform = if cfg!(mobile) {
		Platform::Mobile
	} else {
		Platform::Desktop
	};
	let settings = store.settings().clone();
	let supported = lock::supported(app);
	// A saved lock starts locked, also when the biometric is not available now.
	let lock_enabled = settings.lock_enabled && lock::PLATFORM_HAS_LOCK;
	app.manage(AppState {
		store: Mutex::new(store),
		store_path,
		store_error,
		webviews_dir: data.join("webviews"),
		lock: Mutex::new(Lock::new(lock_enabled, settings.lock_after_secs, supported)),
		notifier: Mutex::new(Notifier::new()),
		badges: Mutex::new(Badges::new()),
		rail: Mutex::new(Rail::new()),
		nav: Mutex::new(HashMap::new()),
		checks: Mutex::new(HashMap::new()),
		pending_open: Mutex::new(None),
		focused: Mutex::new(HashSet::new()),
		covered: Mutex::new(Vec::new()),
		offline: Mutex::new(offline),
		offline_path,
		reach: Mutex::new(Reach::default()),
		mobile_current: Mutex::new(None),
		platform,
		allow_local_http,
		http: ReqwestGet::new(&version)?,
		version,
		started: std::time::Instant::now(),
	});
	app.manage(update::Updates::default());
	windows::create_shell(app)?;
	notifications::listen_clicks(app);
	match platform {
		Platform::Desktop => {
			#[cfg(desktop)]
			{
				tray::create(app)?;
				// The workspaces load hidden behind the shell, so notifications arrive before the first unlock.
				windows::load_hidden(app);
			}
		}
		Platform::Mobile => windows::add_mobile_capabilities(app),
	}
	lock::apply(app);
	#[cfg(desktop)]
	update::start(app);
	let handle = app.clone();
	tauri::async_runtime::spawn(async move {
		loop {
			tokio::time::sleep(OFFLINE_TICK).await;
			handle.state::<AppState>().tick_offline();
		}
	});
	Ok(())
}

fn on_event<R: Runtime>(app: &AppHandle<R>, event: RunEvent) {
	match event {
		RunEvent::WindowEvent { label, event, .. } => on_window_event(app, &label, &event),
		// A phone came back to the app.
		RunEvent::Resumed => lock::on_foreground(app),
		#[cfg(target_os = "macos")]
		RunEvent::Reopen { .. } => windows::show_shell(app),
		// The windows hide when they close, so the app stays in the tray. Only Quit ends the app.
		RunEvent::ExitRequested { code: None, api, .. } => {
			let state = app.state::<AppState>();
			if state.platform == Platform::Desktop && guard(&state.store).settings().close_to_tray {
				api.prevent_exit();
			}
		}
		_ => {}
	}
}

fn on_window_event<R: Runtime>(app: &AppHandle<R>, label: &str, event: &WindowEvent) {
	let state = app.state::<AppState>();
	match event {
		WindowEvent::Focused(true) => {
			guard(&state.focused).insert(label.to_owned());
			lock::on_foreground(app);
		}
		WindowEvent::Focused(false) => {
			guard(&state.focused).remove(label);
			let handle = app.clone();
			tauri::async_runtime::spawn(async move {
				tokio::time::sleep(BACKGROUND_DELAY).await;
				if guard(&handle.state::<AppState>().focused).is_empty() {
					lock::on_background(&handle);
				}
			});
		}
		// A phone tells when the app leaves and when it comes back. The focus of the window does not tell this
		// each time.
		#[cfg(mobile)]
		WindowEvent::Suspended => lock::on_background(app),
		#[cfg(mobile)]
		WindowEvent::Resumed => lock::on_foreground(app),
		WindowEvent::CloseRequested { api, .. } if state.platform == Platform::Desktop => {
			let close_to_tray = guard(&state.store).settings().close_to_tray;
			if label != SHELL_LABEL || close_to_tray {
				// A hidden workspace window keeps its events socket, so its notifications continue.
				api.prevent_close();
				if let Some(window) = app.get_webview_window(label) {
					let _ = window.hide();
				}
			} else {
				app.exit(0);
			}
		}
		WindowEvent::Destroyed => {
			guard(&state.focused).remove(label);
		}
		_ => {}
	}
}

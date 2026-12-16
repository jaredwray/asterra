//! The windows of the app (`apps/client/README.md` › The bridge).
//!
//! - Desktop: the shell window `main`, and one window for each workspace (label `ws-<id>`). Each workspace window
//!   has its own webview data store: `profile_identifier` on macOS 14 and later and on Windows, and a data folder
//!   on Linux.
//! - Mobile: one webview, `main`. It shows the shell or one workspace. The removal of a workspace deletes the
//!   cookies of its origin.
//!
//! Each workspace webview gets the bridge script in the top frame only, and a capability for its origin that allows
//! only the `bridge_*` commands. The Rust core checks each call again (`authorize_bridge`).

use asterra_client_core::bridge::{Platform, SHELL_LABEL, SHELL_ORIGINS};
use asterra_client_core::nav::{NavDecision, NavGuard, NavRequest};
use asterra_client_core::reach::ReachDecision;
use asterra_client_core::store::Workspace;
use asterra_client_core::well_known::HttpGet as _;
use tauri::ipc::CapabilityBuilder;
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::state::{AppState, guard, now_ms};

/// The bridge of a workspace webview. It runs in the top frame only (`initialization_script`). It forwards the
/// bridge commands to the Rust core, which finds the workspace from the webview, never from the arguments.
pub const BRIDGE_JS: &str = r#"(function () {
	if (window.top !== window) return;
	var commands = [
		"info",
		"set_badge",
		"notify",
		"show_workspaces",
		"workspaces",
		"switch_workspace",
		"offline_get",
		"offline_set",
		"page_ready",
	];
	var bridge = Object.freeze({
		v: 1,
		invoke: function (command, args) {
			if (commands.indexOf(command) < 0) return Promise.reject(new Error("Unknown command"));
			var internals = window.__TAURI_INTERNALS__;
			if (!internals) return Promise.reject(new Error("No bridge"));
			return internals.invoke("bridge_" + command, args || {});
		},
	});
	Object.defineProperty(window, "__ASTERRA_NATIVE__", { value: bridge, writable: false, configurable: false });
	// The web app has the mark data-asterra-shell. The error page of a webview has none, so the app can tell a
	// page that did not load ("Cannot reach") from a page of the saved app.
	var ready = function () {
		if (document.querySelector("[data-asterra-shell]")) bridge.invoke("page_ready").catch(function () {});
	};
	if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready);
	else ready();
})();"#;

/// The permissions of a workspace capability: the bridge commands only.
const BRIDGE_PERMISSIONS: [&str; 9] = [
	"allow-bridge-info",
	"allow-bridge-set-badge",
	"allow-bridge-notify",
	"allow-bridge-show-workspaces",
	"allow-bridge-workspaces",
	"allow-bridge-switch-workspace",
	"allow-bridge-offline-get",
	"allow-bridge-offline-set",
	"allow-bridge-page-ready",
];

/// The development server of the shell. Only a debug build accepts it.
pub const DEV_SHELL_ORIGIN: &str = "http://localhost:1421";

/// The origins that the shell can have in this build.
pub fn shell_origins() -> Vec<&'static str> {
	let mut origins = SHELL_ORIGINS.to_vec();
	if cfg!(debug_assertions) {
		origins.push(DEV_SHELL_ORIGIN);
	}
	origins
}

fn is_shell_url(url: &Url) -> bool {
	let custom = format!("{}://{}", url.scheme(), url.host_str().unwrap_or_default());
	let origin = url.origin().ascii_serialization();
	shell_origins()
		.iter()
		.any(|allowed| *allowed == origin || *allowed == custom)
}

/// The URL of the shell at one of its screens.
fn shell_url<R: Runtime>(app: &AppHandle<R>) -> Option<Url> {
	app.get_webview_window(SHELL_LABEL).and_then(|window| {
		let current = window.url().ok()?;
		if is_shell_url(&current) {
			Some(current)
		} else {
			// Mobile: the webview shows a workspace. The shell is at the root of the app URL.
			let base = if cfg!(target_os = "android") || cfg!(target_os = "windows") {
				"http://tauri.localhost/"
			} else {
				"tauri://localhost/"
			};
			Url::parse(base).ok()
		}
	})
}

/// Creates the shell window. The navigation rule allows only the shell origins, and a workspace on mobile.
pub fn create_shell<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<WebviewWindow<R>> {
	let handle = app.clone();
	let builder = WebviewWindowBuilder::new(app, SHELL_LABEL, WebviewUrl::App("index.html".into()))
		.on_navigation(move |url| allow_navigation(&handle, SHELL_LABEL, url, false));
	// Mobile: the one webview also shows each workspace, so it gets the bridge script. Without the script, the
	// web app has no Workspaces item and the person cannot go back to the list. The script also runs on a shell
	// page. The core refuses a bridge call from the shell origin (`authorize_bridge`).
	#[cfg(mobile)]
	let builder = {
		let loads = app.clone();
		builder
			.initialization_script(BRIDGE_JS)
			.on_page_load(move |_window, payload| {
				if payload.event() != PageLoadEvent::Started {
					return;
				}
				// The one webview starts to load the workspace that it shows. A shell page is not a workspace.
				let state = loads.state::<AppState>();
				let current = guard(&state.mobile_current).clone();
				let workspace = current.and_then(|id| guard(&state.store).by_id(&id).cloned());
				if let Some(workspace) = workspace.filter(|workspace| workspace.origin.matches(payload.url())) {
					watch_started(&loads, &workspace);
				}
			})
	};
	#[cfg(desktop)]
	let builder = builder
		.title("Asterra")
		.inner_size(820.0, 640.0)
		.min_inner_size(420.0, 480.0)
		.on_new_window(|_, _| NewWindowResponse::Deny);
	builder.build()
}

/// The navigation rule of a webview. `new_window` is true for `target=_blank` and `window.open`.
fn allow_navigation<R: Runtime>(app: &AppHandle<R>, label: &str, url: &Url, new_window: bool) -> bool {
	let state = app.state::<AppState>();
	// The shell of a desktop app shows only its own pages. The one exception is the link to the release notes of
	// the update that the app found: the system browser opens it.
	if label == SHELL_LABEL && state.platform == Platform::Desktop {
		if !new_window && crate::update::is_notes_url(app, url) {
			use tauri_plugin_opener::OpenerExt;
			let _ = app.opener().open_url(url.as_str(), None::<&str>);
			return false;
		}
		return is_shell_url(url) && !new_window;
	}
	let workspace = {
		let store = guard(&state.store);
		let id = if label == SHELL_LABEL {
			guard(&state.mobile_current).clone()
		} else {
			store.by_label(label).map(|workspace| workspace.id.clone())
		};
		id.and_then(|id| store.by_id(&id).map(|workspace| workspace.origin.clone()))
	};
	// Mobile: while the one webview shows the shell, it can load the shell pages.
	if label == SHELL_LABEL && workspace.is_none() && is_shell_url(url) && !new_window {
		return true;
	}
	let focused = guard(&state.focused).contains(label);
	let decision = guard(&state.nav)
		.entry(label.to_owned())
		.or_insert_with(NavGuard::new)
		.decide(
			NavRequest {
				target: url,
				workspace: workspace.as_ref(),
				new_window,
				window_focused: focused,
			},
			now_ms(),
		);
	match decision {
		NavDecision::Allow => true,
		NavDecision::Cancel => false,
		NavDecision::OpenExternal(target) => {
			use tauri_plugin_opener::OpenerExt;
			let _ = app.opener().open_url(target.as_str(), None::<&str>);
			false
		}
	}
}

/// Lets the webview `label` load exactly `url` one time. The app calls it before it navigates a webview itself.
fn expect<R: Runtime>(app: &AppHandle<R>, label: &str, url: &Url) {
	let state = app.state::<AppState>();
	guard(&state.nav)
		.entry(label.to_owned())
		.or_insert_with(NavGuard::new)
		.expect(url.clone());
}

/// Adds the capability of a workspace: its origin may call the bridge commands from its webview.
fn add_capability<R: Runtime>(app: &AppHandle<R>, workspace: &Workspace, webview_label: &str) -> tauri::Result<()> {
	let mut capability = CapabilityBuilder::new(format!("workspace-{}", workspace.id))
		.remote(format!("{}/*", workspace.origin))
		.local(false)
		.webview(webview_label);
	for permission in BRIDGE_PERMISSIONS {
		capability = capability.permission(permission);
	}
	app.add_capability(capability)
}

/// Adds the capability of each saved workspace (mobile). The desktop adds it when it creates the window.
pub fn add_mobile_capabilities<R: Runtime>(app: &AppHandle<R>) {
	let workspaces = guard(&app.state::<AppState>().store).workspaces().to_vec();
	for workspace in &workspaces {
		let _ = add_capability(app, workspace, SHELL_LABEL);
	}
}

/// The window of a workspace (desktop). It creates the window when it does not exist.
#[cfg(desktop)]
fn workspace_window<R: Runtime>(
	app: &AppHandle<R>,
	workspace: &Workspace,
	start: &Url,
	visible: bool,
) -> tauri::Result<WebviewWindow<R>> {
	let label = workspace.label();
	if let Some(window) = app.get_webview_window(&label) {
		return Ok(window);
	}
	add_capability(app, workspace, &label)?;
	let state = app.state::<AppState>();
	let navigation = app.clone();
	let new_window = app.clone();
	let navigation_label = label.clone();
	let new_window_label = label.clone();
	let loads = app.clone();
	let load_workspace = workspace.clone();
	expect(app, &label, start);
	let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(start.clone()))
		.title(workspace.display_name())
		.inner_size(1200.0, 800.0)
		.min_inner_size(480.0, 480.0)
		.visible(visible)
		.initialization_script(BRIDGE_JS)
		.on_navigation(move |url| allow_navigation(&navigation, &navigation_label, url, false))
		.on_new_window(move |url, _features| {
			allow_navigation(&new_window, &new_window_label, &url, true);
			NewWindowResponse::Deny
		})
		.on_page_load(move |_window, payload| {
			if payload.event() == PageLoadEvent::Started {
				watch_started(&loads, &load_workspace);
			}
		});
	// Each workspace has its own cookies and storage.
	#[cfg(any(target_os = "macos", target_os = "windows"))]
	let builder = builder.profile_identifier(workspace.profile_bytes());
	#[cfg(target_os = "linux")]
	let builder = builder.data_directory(state.webviews_dir.join(&workspace.profile));
	let _ = &state;
	// The window loads `start` now. `WKWebView` reports no start of a load that gets no answer, so the watch
	// starts here.
	watch_asked(app, workspace);
	builder.build()
}

/// Opens a workspace, at `path` when it has one. While the app is locked, it shows the lock screen and opens the
/// workspace after the unlock.
pub fn open_path<R: Runtime>(app: &AppHandle<R>, workspace_id: &str, path: Option<&str>) {
	let state = app.state::<AppState>();
	let Some(workspace) = guard(&state.store).by_id(workspace_id).cloned() else {
		return;
	};
	if !guard(&state.lock).content_visible() {
		if let Some(path) = path {
			*guard(&state.pending_open) = Some((workspace.id.clone(), path.to_owned()));
		}
		show_shell(app);
		return;
	}
	let start = path
		.and_then(|path| workspace.origin.join(path))
		.unwrap_or_else(|| workspace.origin.join("/").expect("the root path is valid"));
	match state.platform {
		Platform::Desktop => open_desktop(app, &workspace, &start, path),
		Platform::Mobile => open_mobile(app, &workspace, &start, path),
	}
}

#[cfg(desktop)]
fn open_desktop<R: Runtime>(app: &AppHandle<R>, workspace: &Workspace, start: &Url, path: Option<&str>) {
	let existed = app.get_webview_window(&workspace.label()).is_some();
	// The window is created hidden. It shows only in `show_if_unlocked`, so a lock after the check in `open_path`
	// keeps it hidden.
	let Ok(window) = workspace_window(app, workspace, start, false) else {
		return;
	};
	let workspace_id = workspace.id.clone();
	let label = workspace.label();
	let path = path.map(str::to_owned);
	let pending = path.clone();
	// "Try again" of the "Cannot reach" screen, or a window that did not load at the start: load it again.
	let reload = existed && guard(&app.state::<AppState>().reach).not_ready(&workspace.id);
	// `start` is the target of `path` when the open has one, so the reload keeps the path.
	if reload {
		expect(app, &label, start);
		watch_asked(app, workspace);
		let _ = window.navigate(start.clone());
	}
	let path = if reload { None } else { path };
	show_if_unlocked(
		app,
		move |_| {
			if existed && let Some(path) = &path {
				send_open(&window, path);
			}
			let _ = window.show();
			let _ = window.unminimize();
			let _ = window.set_focus();
		},
		// The app locked after the check in `open_path`. The unlock shows the window, as each window that the lock
		// hid, so the open is not lost.
		move |app| {
			let state = app.state::<AppState>();
			{
				let mut covered = guard(&state.covered);
				if !covered.contains(&label) {
					covered.push(label);
				}
			}
			if let Some(path) = pending {
				*guard(&state.pending_open) = Some((workspace_id, path));
			}
			show_shell(app);
		},
	);
}

/// Runs `show` on the main thread when the app is unlocked, and `locked` when it is not (desktop).
///
/// A command on the async runtime checks the lock, and then it can wait for the creation of a window. A lock in
/// that time hides each workspace window (`cover_all`), and a later `show` would show content of a locked app.
/// The main thread runs the window calls of `cover_all` one at a time, and the lock state changes before them. A
/// check on the main thread, just before the show, thus sees each lock that can come before the show. A lock
/// after it hides the window again.
#[cfg(desktop)]
fn show_if_unlocked<R: Runtime>(
	app: &AppHandle<R>,
	show: impl FnOnce(&AppHandle<R>) + Send + 'static,
	locked: impl FnOnce(&AppHandle<R>) + Send + 'static,
) {
	let handle = app.clone();
	let _ = app.run_on_main_thread(move || {
		let visible = guard(&handle.state::<AppState>().lock).content_visible();
		if visible {
			show(&handle);
		} else {
			locked(&handle);
		}
	});
}

#[cfg(mobile)]
fn open_desktop<R: Runtime>(_app: &AppHandle<R>, _workspace: &Workspace, _start: &Url, _path: Option<&str>) {}

fn open_mobile<R: Runtime>(app: &AppHandle<R>, workspace: &Workspace, start: &Url, path: Option<&str>) {
	let state = app.state::<AppState>();
	let Some(window) = app.get_webview_window(SHELL_LABEL) else {
		return;
	};
	let same = guard(&state.mobile_current).as_deref() == Some(workspace.id.as_str());
	if same && let Some(path) = path {
		send_open(&window, path);
		return;
	}
	if same {
		return;
	}
	*guard(&state.mobile_current) = Some(workspace.id.clone());
	expect(app, SHELL_LABEL, start);
	watch_asked(app, workspace);
	let _ = window.navigate(start.clone());
}

/// Tells the web app of a workspace to open a path, with no reload. The web app checks the path again.
fn send_open<R: Runtime>(window: &WebviewWindow<R>, path: &str) {
	if !asterra_client_core::deeplink::is_valid(path) {
		return;
	}
	let detail = serde_json::json!({ "path": path });
	let _ = window.eval(format!(
		"window.dispatchEvent(new CustomEvent({:?}, {{ detail: {} }}));",
		"asterra-native-open", detail
	));
}

/// Shows the shell: the list of workspaces, or the lock screen while locked.
pub fn show_shell<R: Runtime>(app: &AppHandle<R>) {
	let state = app.state::<AppState>();
	let Some(window) = app.get_webview_window(SHELL_LABEL) else {
		return;
	};
	if state.platform == Platform::Mobile && guard(&state.mobile_current).take().is_some() {
		if let Some(url) = shell_url(app) {
			expect(app, SHELL_LABEL, &url);
			let _ = window.navigate(url);
		}
		return;
	}
	let _ = window.show();
	// A phone has no minimized window.
	#[cfg(desktop)]
	let _ = window.unminimize();
	let _ = window.set_focus();
}

/// Hides the content of each workspace while the app is locked. On the desktop, it does not show the shell: a
/// lock in the background must not take the focus from a different app.
pub fn cover_all<R: Runtime>(app: &AppHandle<R>) {
	let state = app.state::<AppState>();
	match state.platform {
		// The mutex of `covered` is not held across a window call. Off the main thread, a window call waits for
		// the main thread, and a closure of `show_if_unlocked` there takes this mutex too.
		Platform::Desktop => {
			let mut hidden = Vec::new();
			for (label, window) in app.webview_windows() {
				if label == SHELL_LABEL {
					continue;
				}
				if window.is_visible().unwrap_or(false) {
					hidden.push(label);
				}
				let _ = window.hide();
			}
			{
				let mut covered = guard(&state.covered);
				for label in hidden {
					if !covered.contains(&label) {
						covered.push(label);
					}
				}
			}
			// An unlock between the hide and the lines above found an empty list. Show the windows now.
			let unlocked = guard(&state.lock).content_visible();
			if unlocked {
				uncover_all(app);
			}
		}
		// The one webview goes back to the shell, which shows the lock screen.
		Platform::Mobile => show_shell(app),
	}
}

/// Shows again the workspace windows that the lock hid (desktop). The show runs on the main thread after a new
/// check of the lock (`show_if_unlocked`). When a new lock came first, the labels stay for the next unlock.
#[cfg(desktop)]
pub fn uncover_all<R: Runtime>(app: &AppHandle<R>) {
	show_if_unlocked(
		app,
		|app| {
			let labels = std::mem::take(&mut *guard(&app.state::<AppState>().covered));
			for label in labels {
				if let Some(window) = app.get_webview_window(&label) {
					let _ = window.show();
				}
			}
		},
		|_| {},
	);
}

/// The lock hides no window on a phone (`cover_all` shows the shell there).
#[cfg(mobile)]
pub fn uncover_all<R: Runtime>(_app: &AppHandle<R>) {}

/// Loads each workspace hidden at start (desktop), so notifications arrive before the first unlock.
#[cfg(desktop)]
pub fn load_hidden<R: Runtime>(app: &AppHandle<R>) {
	let workspaces = guard(&app.state::<AppState>().store).workspaces().to_vec();
	for workspace in &workspaces {
		if let Some(start) = workspace.origin.join("/") {
			let _ = workspace_window(app, workspace, &start, false);
		}
	}
}

/// Closes the window of a removed workspace and deletes its data on this device.
pub fn delete_workspace_data<R: Runtime>(app: &AppHandle<R>, workspace: &Workspace) {
	let state = app.state::<AppState>();
	match state.platform {
		Platform::Desktop => {
			if let Some(window) = app.get_webview_window(&workspace.label()) {
				// The profile holds the cookies and the storage of the workspace.
				let _ = window.clear_all_browsing_data();
				let _ = window.destroy();
			}
			#[cfg(target_os = "linux")]
			{
				let _ = std::fs::remove_dir_all(state.webviews_dir.join(&workspace.profile));
			}
		}
		Platform::Mobile => {
			if guard(&state.mobile_current).as_deref() == Some(workspace.id.as_str()) {
				show_shell(app);
			}
			// One webview has the data of all workspaces. Delete the cookies of this origin. The session cookie is
			// one of them, so the host asks for sign-in again. The local storage of the origin stays: no API of
			// the webview deletes the data of one origin.
			if let Some(window) = app.get_webview_window(SHELL_LABEL)
				&& let Some(root) = workspace.origin.join("/")
				&& let Ok(cookies) = window.cookies_for_url(root)
			{
				for cookie in cookies {
					let _ = window.delete_cookie(cookie);
				}
			}
		}
	}
	guard(&state.nav).remove(&workspace.label());
	guard(&state.notifier).forget(&workspace.id);
	guard(&state.rail).forget(&workspace.id);
	guard(&state.reach).forget(&workspace.id);
	// The key of offline mode goes with the workspace. On iOS and Android no webview API deletes the storage of one
	// origin, so without the key the saved records of this workspace are not readable.
	let mut offline = guard(&state.offline);
	if offline.forget(&workspace.id) {
		let _ = state.save_offline(&offline);
	}
}

/// Shows the window of `target` in the place of the window `caller_label` (desktop, the workspace rail). The target
/// window gets the position and the size of the caller, then the caller hides, so the content of one window seems
/// to change. The hidden caller keeps its events socket. A target window that does not exist loads first.
///
/// Call it from a thread that is not the main thread. Do not call it from a command that runs on the main thread:
/// on Windows, the creation of a window deadlocks there. The show runs on the main thread after a new lock check
/// (`show_if_unlocked`).
#[cfg(desktop)]
pub fn switch_desktop<R: Runtime>(app: &AppHandle<R>, caller_label: &str, target: &Workspace) {
	let Some(root) = target.origin.join("/") else {
		return;
	};
	let Ok(window) = workspace_window(app, target, &root, false) else {
		return;
	};
	let caller_label = caller_label.to_owned();
	show_if_unlocked(
		app,
		move |app| {
			// The person put two windows side by side. Keep both, and give the focus to the target.
			if window.is_visible().unwrap_or(false) {
				let _ = window.unminimize();
				let _ = window.set_focus();
				return;
			}
			let caller = app.get_webview_window(&caller_label);
			let replace = caller.as_ref().filter(|caller| {
				caller.is_visible().unwrap_or(false)
					&& !caller.is_fullscreen().unwrap_or(true)
					&& !caller.is_minimized().unwrap_or(true)
			});
			match replace {
				Some(caller) => {
					// The caller hides, so it does not have the focus for the next switch. The focus event of the
					// window comes later. Without this line, a second switch in the queue from the same page passes
					// the focus check.
					guard(&app.state::<AppState>().focused).remove(&caller_label);
					if caller.is_maximized().unwrap_or(false) {
						let _ = window.maximize();
					} else {
						let _ = window.unmaximize();
						if let Ok(position) = caller.outer_position() {
							let _ = window.set_position(position);
						}
						if let Ok(size) = caller.inner_size() {
							let _ = window.set_size(size);
						}
					}
					let _ = window.show();
					let _ = window.set_focus();
					let _ = caller.hide();
				}
				// A full-screen or minimized caller stays. The target shows as a window of its own.
				None => {
					let _ = window.show();
					let _ = window.set_focus();
				}
			}
		},
		// The lock screen is already in front. The switch does nothing.
		|_| {},
	);
}

#[cfg(mobile)]
pub fn switch_desktop<R: Runtime>(_app: &AppHandle<R>, _caller_label: &str, _target: &Workspace) {}

/// Tells the web app of each workspace window that the answer of `workspaces()` can be different (desktop). The
/// event has no data: a page reads the list again through the bridge, which checks the origin of the page.
///
/// While the app is locked, it sends nothing: `workspaces()` refuses each call then. `lock::apply` sends one event
/// after the unlock.
pub fn notify_rails<R: Runtime>(app: &AppHandle<R>) {
	let state = app.state::<AppState>();
	if state.platform != Platform::Desktop || !guard(&state.lock).content_visible() {
		return;
	}
	for (label, window) in app.webview_windows() {
		if label != SHELL_LABEL {
			let _ = window.eval(format!(
				"window.dispatchEvent(new Event({:?}));",
				"asterra-native-workspaces"
			));
		}
	}
}

/// Tells the web app of each workspace that the app is unlocked. A page that started while the app was locked
/// calls `offline.get()` again. The event has no data.
pub fn notify_unlock<R: Runtime>(app: &AppHandle<R>) {
	let state = app.state::<AppState>();
	if !guard(&state.lock).content_visible() {
		return;
	}
	let script = format!("window.dispatchEvent(new Event({:?}));", "asterra-native-lock");
	match state.platform {
		Platform::Desktop => {
			for (label, window) in app.webview_windows() {
				if label != SHELL_LABEL {
					let _ = window.eval(&script);
				}
			}
		}
		Platform::Mobile => {
			if guard(&state.mobile_current).is_some()
				&& let Some(window) = app.get_webview_window(SHELL_LABEL)
			{
				let _ = window.eval(&script);
			}
		}
	}
}

/// The app asks a webview for a load of a workspace: it creates the window, or it navigates the webview. Call it
/// before the load starts. The watch starts here, because `WKWebView` (macOS and iOS) reports the start of a load
/// only after the server answered. A load with no network gives no report there.
///
/// The navigation rule (`allow_navigation`) starts no watch. It also runs for a frame and for a navigation in the
/// same page, and Tauri gives it only the URL. A watch from there can hide a page that is ready.
fn watch_asked<R: Runtime>(app: &AppHandle<R>, workspace: &Workspace) {
	let token = guard(&app.state::<AppState>().reach).on_asked(&workspace.id, now_ms());
	watch_reach(app, workspace, token);
}

/// The webview reports the start of a page load of a workspace. The first report of a load that the app asked for
/// starts no second watch (`Reach::on_started`). Each other report is a new load with its own watch, for example a
/// reload that the page does.
fn watch_started<R: Runtime>(app: &AppHandle<R>, workspace: &Workspace) {
	let token = guard(&app.state::<AppState>().reach).on_started(&workspace.id, now_ms());
	if let Some(token) = token {
		watch_reach(app, workspace, token);
	}
}

/// Watches the page load `token` of a workspace for the "Cannot reach" screen (`asterra_client_core::reach`). It
/// reads `/.well-known/asterra` of the workspace, then applies the rule until it decides.
fn watch_reach<R: Runtime>(app: &AppHandle<R>, workspace: &Workspace, token: u64) {
	let handle = app.clone();
	let id = workspace.id.clone();
	let probe = workspace.origin.well_known_url();
	tauri::async_runtime::spawn(async move {
		let http = handle.state::<AppState>().http.clone();
		let answered = http.get(&probe).await.is_ok_and(|reply| reply.status == 200);
		guard(&handle.state::<AppState>().reach).on_probe(&id, token, answered);
		loop {
			let decision = guard(&handle.state::<AppState>().reach).decide(&id, token, now_ms());
			match decision {
				ReachDecision::Show => return,
				ReachDecision::Wait(wait) => tokio::time::sleep(std::time::Duration::from_millis(wait)).await,
				ReachDecision::CannotReach => {
					show_cannot_reach(&handle, &id);
					return;
				}
			}
		}
	});
}

/// Shows the "Cannot reach <workspace>" screen of the shell in the place of the error page of the webview. A
/// workspace window that loads hidden at the start stays hidden: the screen shows only for a window that the
/// person sees.
fn show_cannot_reach<R: Runtime>(app: &AppHandle<R>, workspace_id: &str) {
	let state = app.state::<AppState>();
	if !guard(&state.lock).content_visible() {
		return;
	}
	match state.platform {
		Platform::Desktop => {
			let Some(label) = guard(&state.store).by_id(workspace_id).map(Workspace::label) else {
				return;
			};
			let handle = app.clone();
			let id = workspace_id.to_owned();
			let _ = app.run_on_main_thread(move || {
				let Some(window) = handle.get_webview_window(&label) else {
					return;
				};
				if !window.is_visible().unwrap_or(false) {
					return;
				}
				let _ = window.hide();
				show_shell(&handle);
				let _ = handle.emit_to(SHELL_LABEL, "cannot-reach", id);
			});
		}
		Platform::Mobile => {
			if guard(&state.mobile_current).as_deref() != Some(workspace_id) {
				return;
			}
			let Some(window) = app.get_webview_window(SHELL_LABEL) else {
				return;
			};
			*guard(&state.mobile_current) = None;
			if let Some(mut url) = shell_url(app) {
				url.set_fragment(Some(&format!("/unreachable/{workspace_id}")));
				expect(app, SHELL_LABEL, &url);
				let _ = window.navigate(url);
			}
		}
	}
}

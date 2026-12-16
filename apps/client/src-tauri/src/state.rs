//! The state of the app. Each lock is held only for a short, synchronous step: never across an `await`.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use asterra_client_core::badge::Badges;
use asterra_client_core::bridge::Platform;
use asterra_client_core::fetch::ReqwestGet;
use asterra_client_core::lock::Lock;
use asterra_client_core::nav::NavGuard;
use asterra_client_core::notify::Notifier;
use asterra_client_core::offline::OfflineStore;
use asterra_client_core::rail::Rail;
use asterra_client_core::reach::Reach;
use asterra_client_core::store::Store;
use asterra_client_core::well_known::Verified;

/// A host check lives this long. Then the person must check the host again.
pub const CHECK_LIFETIME: Duration = Duration::from_secs(10 * 60);

pub struct AppState {
	pub store: Mutex<Store>,
	pub store_path: PathBuf,
	/// Set when the app cannot read the saved list. Then the app never writes the file, and the shell shows this.
	pub store_error: Option<String>,
	/// The folder of the webview data of each workspace on Linux (`<data>/webviews/<profile>`).
	pub webviews_dir: PathBuf,
	pub lock: Mutex<Lock>,
	pub notifier: Mutex<Notifier>,
	pub badges: Mutex<Badges>,
	/// The keys and the rate limits of the workspace rail (`workspaces()`, `switchWorkspace()`).
	pub rail: Mutex<Rail>,
	/// The navigation state of each webview, by label.
	pub nav: Mutex<HashMap<String, NavGuard>>,
	/// The host checks that the person did not confirm yet, by token.
	pub checks: Mutex<HashMap<String, (Verified, Instant)>>,
	/// The workspace and the path to open after an unlock (a click on a notification while locked).
	pub pending_open: Mutex<Option<(String, String)>>,
	/// The labels of the windows that have the focus. The navigation rule reads it: a callback of the webview must
	/// not ask the window, because that can wait for the main thread.
	pub focused: Mutex<HashSet<String>>,
	/// The workspace windows that were visible when the app locked. The unlock shows them again (desktop).
	pub covered: Mutex<Vec<String>>,
	/// The choice and the key of offline mode for each workspace (`asterra_client_core::offline`).
	pub offline: Mutex<OfflineStore>,
	/// The file of `offline`: `offline.json` in the local data folder of the app, apart from the workspace list.
	pub offline_path: PathBuf,
	/// The signals of the last page load of each workspace, for the "Cannot reach" screen.
	pub reach: Mutex<Reach>,
	/// The workspace that the one webview shows (mobile). `None` while it shows the shell.
	pub mobile_current: Mutex<Option<String>>,
	pub platform: Platform,
	/// Only a debug build saves `http://localhost:<port>`.
	pub allow_local_http: bool,
	pub http: ReqwestGet,
	pub version: String,
	/// The time when the app started. `monotonic_ms` counts from it.
	pub started: Instant,
}

/// Locks a mutex. A panic in a different thread does not stop the app: the data stays usable.
pub fn guard<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
	mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Milliseconds since the Unix epoch.
pub fn now_ms() -> u64 {
	SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map(|elapsed| elapsed.as_millis() as u64)
		.unwrap_or(0)
}

/// The platform name of `info()` and `app_info()`.
pub fn platform_name() -> &'static str {
	if cfg!(target_os = "macos") {
		"macos"
	} else if cfg!(target_os = "windows") {
		"windows"
	} else if cfg!(target_os = "ios") {
		"ios"
	} else if cfg!(target_os = "android") {
		"android"
	} else {
		"linux"
	}
}

impl AppState {
	/// Milliseconds since the app started. This clock does not go back when the system clock changes. The rate
	/// limit of the workspace rail uses it.
	pub fn monotonic_ms(&self) -> u64 {
		u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX)
	}

	/// Saves the offline state. A failure is an error for the caller: the change is not on disk.
	pub fn save_offline(&self, offline: &OfflineStore) -> Result<(), String> {
		offline
			.save(&self.offline_path)
			.map_err(|_| "The app could not save the offline setting of this device.".to_owned())
	}

	/// Deletes each ended key of offline mode, also when no page runs. The app calls it at the start, when it
	/// comes to the foreground and on a timer.
	pub fn tick_offline(&self) {
		let mut offline = guard(&self.offline);
		if offline.tick(now_ms()) {
			let _ = self.save_offline(&offline);
		}
	}

	/// Saves the store. A failure is an error for the person: the change is not on disk.
	pub fn save(&self, store: &Store) -> Result<(), String> {
		if let Some(error) = &self.store_error {
			return Err(error.clone());
		}
		store.save(&self.store_path).map_err(|error| error.to_string())
	}
}

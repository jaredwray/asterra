//! The app update on desktop: the Tauri updater with the rules of `asterra_client_core::update`.
//!
//! The build sets the update host (`ASTERRA_UPDATE_URL`) and the public key of the update signature
//! (`ASTERRA_UPDATER_PUBKEY`). When one of them is empty, the app does not register the updater plugin, makes no
//! request, and the shell says that this build has no updates. Only the shell commands below start a check or an
//! install. The updater plugin has its own commands, but no capability allows them, so no webview can call them.

use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use asterra_client_core::update::{Channel, Later, install_gate, show_notice};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime, State, Webview};
use url::Url;

use crate::commands_shell::{shell_only, unlocked};
use crate::state::{AppState, guard, now_ms};

/// The public key and the update host of this build. `build.rs` refuses a build with a bad value.
const PUBKEY: Option<&str> = option_env!("ASTERRA_UPDATER_PUBKEY");
const UPDATE_URL: Option<&str> = option_env!("ASTERRA_UPDATE_URL");

/// The event that tells the shell to read `update_status` again.
pub const UPDATE_EVENT: &str = "update-changed";

/// The public key and the update host, when the build has both.
pub fn config() -> Option<(&'static str, Url)> {
	let key = PUBKEY.filter(|key| !key.trim().is_empty())?;
	let url = Url::parse(UPDATE_URL.filter(|url| !url.trim().is_empty())?).ok()?;
	Some((key, url))
}

/// What the updater does now.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Phase {
	#[default]
	Idle,
	Checking,
	/// The last check found no update.
	Current,
	Available {
		version: String,
		notes: Option<String>,
	},
	Downloading {
		version: String,
		notes: Option<String>,
		done: u64,
		total: Option<u64>,
	},
	Error {
		message: String,
	},
}

/// The update state of the app. It is not saved: each start checks again.
#[derive(Default)]
pub struct Updates {
	pub phase: Mutex<Phase>,
	/// The time of the last finished check (wall clock), for the schedule and for Settings.
	pub last_check_ms: Mutex<Option<u64>>,
	/// Each check and each channel change gets a new number. A check that ends when the number is not its own
	/// changes nothing, so an old answer cannot replace a newer check or an offer of the old channel.
	pub generation: AtomicU64,
	#[cfg(desktop)]
	pub pending: Mutex<Option<tauri_plugin_updater::Update>>,
}

/// The answer of `update_status`.
#[derive(Serialize)]
pub struct UpdateStatus {
	/// False when the build has no update host or no public key, and on a phone.
	available_in_build: bool,
	check: bool,
	channel: Channel,
	phase: Phase,
	/// True when the shell shows the notice: an update is available, and "Later" does not hide it.
	notice: bool,
	last_check_ms: Option<u64>,
}

fn set_phase<R: Runtime>(app: &AppHandle<R>, phase: Phase) {
	*guard(&app.state::<Updates>().phase) = phase;
	let _ = app.emit_to(asterra_client_core::bridge::SHELL_LABEL, UPDATE_EVENT, ());
}

fn status(state: &AppState, updates: &Updates) -> UpdateStatus {
	let prefs = guard(&state.store).update_prefs().clone();
	let phase = guard(&updates.phase).clone();
	let notice = match &phase {
		Phase::Available { version, .. } => show_notice(version, prefs.later.as_ref(), now_ms()),
		Phase::Downloading { .. } => true,
		_ => false,
	};
	UpdateStatus {
		available_in_build: cfg!(desktop) && config().is_some(),
		check: prefs.check,
		channel: prefs.channel,
		phase,
		notice,
		last_check_ms: *guard(&updates.last_check_ms),
	}
}

/// True when `url` is the release notes link of the update that the app found. `check_offer` accepted that link:
/// it is the GitHub release of the offered version.
pub fn is_notes_url<R: Runtime>(app: &AppHandle<R>, url: &Url) -> bool {
	match &*guard(&app.state::<Updates>().phase) {
		Phase::Available { notes: Some(notes), .. } | Phase::Downloading { notes: Some(notes), .. } => {
			notes.as_str() == url.as_str()
		}
		_ => false,
	}
}

/// Registers the updater plugin when the build has a key and a host.
#[cfg(desktop)]
pub fn plugin<R: Runtime>() -> Option<tauri::plugin::TauriPlugin<R, tauri_plugin_updater::Config>> {
	let (key, _) = config()?;
	Some(tauri_plugin_updater::Builder::new().pubkey(key).build())
}

/// Starts the schedule: a check 30 seconds after the start, then one each 24 hours, while the checks are on.
#[cfg(desktop)]
pub fn start<R: Runtime>(app: &AppHandle<R>) {
	use asterra_client_core::update::check_due;
	if config().is_none() {
		return;
	}
	let app = app.clone();
	let started = now_ms();
	tauri::async_runtime::spawn(async move {
		loop {
			tokio::time::sleep(std::time::Duration::from_secs(15)).await;
			let state = app.state::<AppState>();
			let enabled = guard(&state.store).update_prefs().check;
			let last = *guard(&app.state::<Updates>().last_check_ms);
			let busy = matches!(
				*guard(&app.state::<Updates>().phase),
				Phase::Checking | Phase::Downloading { .. }
			);
			if !busy && check_due(true, enabled, started, last, now_ms()) {
				run_check(&app, false).await;
			}
		}
	});
}

/// One check. "Check now" passes `now = true`: it asks with bucket 0, so it gets each release in rollout.
#[cfg(desktop)]
async fn run_check<R: Runtime>(app: &AppHandle<R>, now: bool) {
	use asterra_client_core::update::{check_offer, endpoint};
	let Some((_, base)) = config() else { return };
	let state = app.state::<AppState>();
	let (channel, bucket) = {
		let mut store = guard(&state.store);
		let (bucket, changed) = store.ensure_update_bucket();
		if changed {
			let _ = state.save(&store);
		}
		(store.update_prefs().channel, bucket)
	};
	let generation = app.state::<Updates>().generation.fetch_add(1, Ordering::SeqCst) + 1;
	set_phase(app, Phase::Checking);
	let result = fetch(app, &endpoint(&base, channel, if now { 0 } else { bucket })).await;
	if app.state::<Updates>().generation.load(Ordering::SeqCst) != generation {
		// A channel change or a newer check started during this check. That one owns the state.
		return;
	}
	*guard(&app.state::<Updates>().last_check_ms) = Some(now_ms());
	let phase = match result {
		Ok(None) => Phase::Current,
		Ok(Some(update)) => match check_offer(&offer_of(&update), &state.version, channel, &base) {
			Ok(()) => {
				let phase = Phase::Available {
					version: update.version.clone(),
					notes: update.body.clone(),
				};
				*guard(&app.state::<Updates>().pending) = Some(update);
				phase
			}
			Err(error) => Phase::Error {
				message: error.to_string(),
			},
		},
		Err(_) => Phase::Error {
			message: "The app cannot reach the update server.".into(),
		},
	};
	if !matches!(phase, Phase::Available { .. }) {
		*guard(&app.state::<Updates>().pending) = None;
	}
	set_phase(app, phase);
}

#[cfg(desktop)]
fn offer_of(update: &tauri_plugin_updater::Update) -> asterra_client_core::update::Offer {
	asterra_client_core::update::Offer {
		version: update.version.clone(),
		url: update.download_url.to_string(),
		notes: update.body.clone(),
		signature: update.signature.clone(),
	}
}

/// The channel changed in Settings. An offer of the old channel goes, so the stable channel cannot install a
/// preview. A download that started continues: the person chose to install it.
pub fn channel_changed<R: Runtime>(app: &AppHandle<R>) {
	app.state::<Updates>().generation.fetch_add(1, Ordering::SeqCst);
	if matches!(*guard(&app.state::<Updates>().phase), Phase::Downloading { .. }) {
		return;
	}
	#[cfg(desktop)]
	{
		*guard(&app.state::<Updates>().pending) = None;
	}
	set_phase(app, Phase::Idle);
}

/// Asks the update endpoint. The updater fills in the target, the arch, the bundle type and the version.
#[cfg(desktop)]
async fn fetch<R: Runtime>(app: &AppHandle<R>, endpoint: &str) -> Result<Option<tauri_plugin_updater::Update>, String> {
	use tauri_plugin_updater::UpdaterExt;
	let url = Url::parse(endpoint).map_err(|error| error.to_string())?;
	let updater = app
		.updater_builder()
		.endpoints(vec![url])
		.map_err(|error| error.to_string())?
		.build()
		.map_err(|error| error.to_string())?;
	updater.check().await.map_err(|error| error.to_string())
}

#[tauri::command]
pub fn update_status<R: Runtime>(
	webview: Webview<R>,
	state: State<'_, AppState>,
	updates: State<'_, Updates>,
) -> Result<UpdateStatus, String> {
	shell_only(&webview)?;
	unlocked(&state)?;
	Ok(status(&state, &updates))
}

/// "Check now" in Settings. It works also when the automatic checks are off.
#[tauri::command]
pub async fn update_check<R: Runtime>(
	app: AppHandle<R>,
	webview: Webview<R>,
	state: State<'_, AppState>,
	updates: State<'_, Updates>,
) -> Result<UpdateStatus, String> {
	shell_only(&webview)?;
	unlocked(&state)?;
	if !cfg!(desktop) || config().is_none() {
		return Err("Updates are not available in this build.".into());
	}
	if matches!(*guard(&updates.phase), Phase::Checking | Phase::Downloading { .. }) {
		return Err("The app is busy with the update. Try again in a moment.".into());
	}
	#[cfg(desktop)]
	run_check(&app, true).await;
	#[cfg(mobile)]
	let _ = app;
	Ok(status(&state, &updates))
}

/// Downloads, verifies and installs the update, then starts the new version. The app must be unlocked.
#[tauri::command]
pub fn update_install<R: Runtime>(
	app: AppHandle<R>,
	webview: Webview<R>,
	state: State<'_, AppState>,
	updates: State<'_, Updates>,
) -> Result<(), String> {
	shell_only(&webview)?;
	let locked = !guard(&state.lock).content_visible();
	#[cfg(desktop)]
	{
		let pending = guard(&updates.pending).clone();
		install_gate(locked, pending.is_some()).map_err(|error| error.to_string())?;
		if matches!(*guard(&updates.phase), Phase::Downloading { .. }) {
			return Err("The download is already in progress.".into());
		}
		let update = pending.expect("the gate checked the update");
		// Check the offer again against the channel of now. Settings can change between the check and the install.
		let Some((_, base)) = config() else {
			return Err("Updates are not available in this build.".into());
		};
		let channel = guard(&state.store).update_prefs().channel;
		asterra_client_core::update::check_offer(&offer_of(&update), &state.version, channel, &base)
			.map_err(|error| error.to_string())?;
		let version = update.version.clone();
		let notes = update.body.clone();
		set_phase(
			&app,
			Phase::Downloading {
				version: version.clone(),
				notes: notes.clone(),
				done: 0,
				total: None,
			},
		);
		tauri::async_runtime::spawn(async move {
			let mut done = 0u64;
			let mut shown = 0u64;
			let progress_app = app.clone();
			let progress_version = version.clone();
			let result = update
				.download_and_install(
					move |chunk, total| {
						done += chunk as u64;
						// Tell the shell about each megabyte, not about each chunk.
						if done - shown >= 1_000_000 || Some(done) == total {
							shown = done;
							set_phase(
								&progress_app,
								Phase::Downloading {
									version: progress_version.clone(),
									notes: notes.clone(),
									done,
									total,
								},
							);
						}
					},
					|| {},
				)
				.await;
			match result {
				// On Windows the installer closes the app. On macOS and Linux the app starts the new version.
				Ok(()) => app.restart(),
				Err(_) => set_phase(
					&app,
					Phase::Error {
						message: "The update did not install. The signature or the download failed.".into(),
					},
				),
			}
		});
		Ok(())
	}
	#[cfg(mobile)]
	{
		let _ = (app, updates);
		install_gate(locked, false).map_err(|error| error.to_string())
	}
}

/// "Later": the notice of this version does not show again for 7 days.
#[tauri::command]
pub fn update_later<R: Runtime>(
	webview: Webview<R>,
	state: State<'_, AppState>,
	updates: State<'_, Updates>,
) -> Result<UpdateStatus, String> {
	shell_only(&webview)?;
	unlocked(&state)?;
	let Phase::Available { version, .. } = guard(&updates.phase).clone() else {
		return Err("No update is available.".into());
	};
	{
		let mut store = guard(&state.store);
		let previous = store.update_prefs().later.clone();
		store.set_update_later(Some(Later::new(&version, now_ms())));
		if let Err(error) = state.save(&store) {
			store.set_update_later(previous);
			return Err(error);
		}
	}
	Ok(status(&state, &updates))
}

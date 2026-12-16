//! The rule that selects the "Cannot reach <workspace>" screen (`apps/client/README.md` › The saved app).
//!
//! Tauri reports the start and the end of a page load, not a failure. So the app uses two signals:
//!
//! - The page is ready: the bridge script found the mark `data-asterra-shell` of the web app. The error page of
//!   a webview has no such mark. A page from the saved app of offline mode has it.
//! - The probe: at each start of a load, the app reads `/.well-known/asterra` of the workspace.
//!
//! A load has two possible starts. The app asks the webview for a load (`on_asked`): it creates the window, or it
//! navigates the webview. The webview reports the start of a load (`on_started`). On `WKWebView`, that report
//! comes only after the server answered, so a load with no network gives no report. Thus the watch starts where
//! the app asks. The report that follows belongs to the same load, and starts no second watch.
//!
//! A ready page, or a probe that got an answer, shows the workspace. A probe that failed, with no ready page
//! after `GRACE_MS`, shows the "Cannot reach" screen. The functions take the time as an argument.

use std::collections::HashMap;

/// After a failed probe, the time that a saved app has to make the page ready.
pub const GRACE_MS: u64 = 4_000;

/// The interval of a check while the probe has no result.
pub const PROBE_WAIT_MS: u64 = 250;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReachDecision {
	/// Show the workspace (or do nothing: the workspace shows).
	Show,
	/// Decide again after this many milliseconds.
	Wait(u64),
	/// Show the "Cannot reach" screen.
	CannotReach,
}

#[derive(Debug, Clone, Copy)]
struct Load {
	token: u64,
	started_ms: u64,
	ready: bool,
	probe: Option<bool>,
	/// The app asked for this load, and the webview did not report its start yet.
	asked: bool,
}

/// The state of the last page load of each workspace, by the id of the workspace.
#[derive(Debug, Default)]
pub struct Reach {
	loads: HashMap<String, Load>,
	next_token: u64,
}

impl Reach {
	/// The app asked the webview for a load of the workspace: a new window, or a navigation that the app does.
	/// Each earlier signal of the workspace stops applying. Returns the token of this load: a probe and a
	/// decision name it, so the watch of an older load stops.
	pub fn on_asked(&mut self, workspace_id: &str, now_ms: u64) -> u64 {
		self.begin(workspace_id, now_ms, true)
	}

	/// The webview reports the start of a page load of the workspace.
	///
	/// - The app asked for a load, and this is its first report: the load has its watch. Returns `None`.
	/// - Each other report is a new load, for example a reload that the page does. Each earlier signal of the
	///   workspace stops applying. Returns the token of the new load.
	pub fn on_started(&mut self, workspace_id: &str, now_ms: u64) -> Option<u64> {
		if let Some(load) = self
			.loads
			.get_mut(workspace_id)
			.filter(|load| load.asked && !load.ready)
		{
			load.asked = false;
			return None;
		}
		Some(self.begin(workspace_id, now_ms, false))
	}

	fn begin(&mut self, workspace_id: &str, now_ms: u64, asked: bool) -> u64 {
		self.next_token += 1;
		let token = self.next_token;
		self.loads.insert(
			workspace_id.to_owned(),
			Load {
				token,
				started_ms: now_ms,
				ready: false,
				probe: None,
				asked,
			},
		);
		token
	}

	/// The page of the workspace has the mark of the web app.
	pub fn on_ready(&mut self, workspace_id: &str) {
		if let Some(load) = self.loads.get_mut(workspace_id) {
			load.ready = true;
		}
	}

	/// The probe of the load `token` ended. `answered` is true when the server answered.
	pub fn on_probe(&mut self, workspace_id: &str, token: u64, answered: bool) {
		if let Some(load) = self.loads.get_mut(workspace_id).filter(|load| load.token == token) {
			load.probe = Some(answered);
		}
	}

	/// The decision for the load `token`. A newer load, or no load, gives `Show`: the watch of this load stops.
	pub fn decide(&self, workspace_id: &str, token: u64, now_ms: u64) -> ReachDecision {
		let Some(load) = self.loads.get(workspace_id).filter(|load| load.token == token) else {
			return ReachDecision::Show;
		};
		if load.ready {
			return ReachDecision::Show;
		}
		match load.probe {
			Some(true) => ReachDecision::Show,
			None => ReachDecision::Wait(PROBE_WAIT_MS),
			Some(false) => {
				let end = load.started_ms.saturating_add(GRACE_MS);
				if now_ms >= end {
					ReachDecision::CannotReach
				} else {
					ReachDecision::Wait(end - now_ms)
				}
			}
		}
	}

	/// True when the last load of the workspace has no ready page. "Try again" loads the start page again only
	/// then.
	pub fn not_ready(&self, workspace_id: &str) -> bool {
		self.loads.get(workspace_id).is_some_and(|load| !load.ready)
	}

	/// Deletes the state of a removed workspace.
	pub fn forget(&mut self, workspace_id: &str) {
		self.loads.remove(workspace_id);
	}
}

//! The navigation rules of a workspace webview.
//!
//! A webview stays on the origin of its workspace. The core cancels a navigation to a different origin. It
//! opens an `https:` or a `mailto:` URL in the system browser only while the window of that workspace has the
//! focus, and with a rate limit. The webview gives no user gesture bit to the app, so the focus and the rate
//! limit stand in for it (`apps/client/README.md` › The bridge, rule 4).

use url::Url;

use crate::origin::Origin;

/// The largest burst of external links.
pub const EXTERNAL_BURST: u32 = 3;
/// One new external link each 2 seconds.
pub const EXTERNAL_REFILL_MS: u64 = 2_000;

/// One navigation request.
#[derive(Debug, Clone, Copy)]
pub struct NavRequest<'a> {
	pub target: &'a Url,
	/// The origin of the workspace of this webview. `None` while the webview shows the shell (mobile).
	pub workspace: Option<&'a Origin>,
	/// True for a request to open a new window (`target=_blank` or `window.open`).
	pub new_window: bool,
	pub window_focused: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NavDecision {
	Allow,
	Cancel,
	OpenExternal(Url),
}

/// The navigation state of one webview.
#[derive(Debug, Clone)]
pub struct NavGuard {
	expected: Option<Url>,
	tokens: u32,
	updated_ms: u64,
}

impl Default for NavGuard {
	fn default() -> Self {
		Self {
			expected: None,
			tokens: EXTERNAL_BURST,
			updated_ms: 0,
		}
	}
}

impl NavGuard {
	pub fn new() -> Self {
		Self::default()
	}

	/// Allows one navigation to exactly `url`. The app calls it just before it navigates the webview itself,
	/// for example to open a workspace or the lock screen on mobile.
	pub fn expect(&mut self, url: Url) {
		self.expected = Some(url);
	}

	pub fn decide(&mut self, request: NavRequest<'_>, now_ms: u64) -> NavDecision {
		if self.expected.as_ref() == Some(request.target) {
			self.expected = None;
			return NavDecision::Allow;
		}
		if matches!(request.target.as_str(), "about:blank" | "about:srcdoc") && !request.new_window {
			return NavDecision::Allow;
		}
		if !request.new_window && request.workspace.is_some_and(|origin| origin.matches(request.target)) {
			return NavDecision::Allow;
		}
		let external = match request.target.scheme() {
			"https" => {
				request.target.host_str().is_some()
					&& request.target.username().is_empty()
					&& request.target.password().is_none()
			}
			"mailto" => true,
			_ => false,
		};
		if !external || !request.window_focused || !self.take_token(now_ms) {
			return NavDecision::Cancel;
		}
		NavDecision::OpenExternal(request.target.clone())
	}

	fn take_token(&mut self, now_ms: u64) -> bool {
		let refill = now_ms.saturating_sub(self.updated_ms) / EXTERNAL_REFILL_MS;
		if refill > 0 {
			self.tokens = EXTERNAL_BURST.min(self.tokens.saturating_add(u32::try_from(refill).unwrap_or(u32::MAX)));
			self.updated_ms += refill * EXTERNAL_REFILL_MS;
		}
		if self.tokens == 0 {
			return false;
		}
		self.tokens -= 1;
		true
	}
}

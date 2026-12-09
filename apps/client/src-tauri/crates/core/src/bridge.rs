//! The guard of each native command.
//!
//! Tauri checks the capability of a command. These rules apply also, and the Rust core checks them for each
//! call (`apps/client/README.md` › The bridge):
//!
//! - A bridge command finds the workspace from the webview that calls, never from the arguments. On the
//!   desktop, the label `ws-<id>` gives the workspace. On mobile, the one webview shows one workspace at a
//!   time, and its top-level origin gives the workspace.
//! - The top-level URL of the webview must be on exactly the origin of that workspace.
//! - A shell command must come from the webview `main` while it shows the bundled shell.

use url::Url;

use crate::store::{Store, Workspace};

/// The label of the shell webview.
pub const SHELL_LABEL: &str = "main";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
	Desktop,
	Mobile,
}

/// The webview that calls a command.
#[derive(Debug, Clone, Copy)]
pub struct Caller<'a> {
	pub webview_label: &'a str,
	/// The current top-level URL of the webview.
	pub top_url: &'a Url,
}

/// The reasons to refuse a call. The message goes to the caller.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum BridgeError {
	#[error("This page is not a saved workspace.")]
	UnknownWorkspace,
	#[error("This page is not on the origin of its workspace.")]
	WrongOrigin,
	#[error("Only the app can call this command.")]
	NotShell,
	#[error("The app is locked.")]
	Locked,
	#[error("This command is not available on this platform.")]
	Unsupported,
	#[error("The window of this workspace does not have the focus.")]
	NotFocused,
	#[error("Too many changes of workspace. Try again.")]
	RateLimited,
	#[error("This workspace is not in the list.")]
	UnknownTarget,
}

/// Finds the workspace of a bridge call, or refuses it.
pub fn authorize_bridge<'s>(
	store: &'s Store,
	platform: Platform,
	caller: Caller<'_>,
) -> Result<&'s Workspace, BridgeError> {
	let workspace = match platform {
		Platform::Desktop => store
			.by_label(caller.webview_label)
			.ok_or(BridgeError::UnknownWorkspace)?,
		Platform::Mobile => {
			if caller.webview_label != SHELL_LABEL {
				return Err(BridgeError::UnknownWorkspace);
			}
			store.by_origin(caller.top_url).ok_or(BridgeError::UnknownWorkspace)?
		}
	};
	if !workspace.origin.matches(caller.top_url) {
		return Err(BridgeError::WrongOrigin);
	}
	Ok(workspace)
}

/// Accepts a shell call only from the webview `main` on one of `app_urls` (the origins of the bundled shell).
pub fn authorize_shell(caller: Caller<'_>, app_origins: &[&str]) -> Result<(), BridgeError> {
	if caller.webview_label != SHELL_LABEL {
		return Err(BridgeError::NotShell);
	}
	let origin = caller.top_url.origin().ascii_serialization();
	// `tauri://localhost` has an opaque origin in the URL standard, so compare the scheme and host also.
	let custom = format!(
		"{}://{}",
		caller.top_url.scheme(),
		caller.top_url.host_str().unwrap_or_default()
	);
	if app_origins
		.iter()
		.any(|allowed| *allowed == origin || *allowed == custom)
	{
		Ok(())
	} else {
		Err(BridgeError::NotShell)
	}
}

/// The origins of the bundled shell. Tauri serves it as `tauri://localhost` on macOS, iOS and Linux, and as
/// `http(s)://tauri.localhost` on Windows and Android.
pub const SHELL_ORIGINS: [&str; 3] = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"];

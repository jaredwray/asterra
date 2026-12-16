//! Generates the ACL permissions of the app commands. A workspace capability allows only the `bridge_*` commands.
//! The shell capability (`capabilities/shell.json`) allows the shell commands. It also checks the update settings
//! of the build (`src/update.rs`).

const SHELL_COMMANDS: &[&str] = &[
	"workspaces_list",
	"workspace_check",
	"workspace_add",
	"workspace_remove",
	"workspace_rename",
	"workspaces_reorder",
	"workspace_open",
	"settings_get",
	"settings_set",
	"lock_status",
	"lock_unlock",
	"lock_now",
	"app_info",
	"update_status",
	"update_check",
	"update_install",
	"update_later",
];

const BRIDGE_COMMANDS: &[&str] = &[
	"bridge_info",
	"bridge_set_badge",
	"bridge_notify",
	"bridge_show_workspaces",
	"bridge_workspaces",
	"bridge_switch_workspace",
	"bridge_offline_get",
	"bridge_offline_set",
	"bridge_page_ready",
];

/// Checks the update settings of the build. Both empty: the app has no updater. Only one set, a host that is
/// not HTTPS, or a key that is not base64 stops the build.
fn check_update_config() {
	println!("cargo:rerun-if-env-changed=ASTERRA_UPDATER_PUBKEY");
	println!("cargo:rerun-if-env-changed=ASTERRA_UPDATE_URL");
	let key = std::env::var("ASTERRA_UPDATER_PUBKEY").unwrap_or_default();
	let url = std::env::var("ASTERRA_UPDATE_URL").unwrap_or_default();
	match (key.trim().is_empty(), url.trim().is_empty()) {
		(true, true) => return,
		(false, false) => {}
		_ => panic!("set both ASTERRA_UPDATER_PUBKEY and ASTERRA_UPDATE_URL, or neither"),
	}
	let base64 = key
		.trim()
		.bytes()
		.all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=');
	assert!(
		base64 && key.trim().len() >= 40,
		"ASTERRA_UPDATER_PUBKEY must be the base64 public key of `tauri signer generate`"
	);
	let url = url.trim();
	let host = url.strip_prefix("https://").unwrap_or_default();
	assert!(
		!host.is_empty() && !host.contains(['/', '?', '#', '@']),
		"ASTERRA_UPDATE_URL must be an HTTPS origin with no path, for example https://dev.asterra.org"
	);
}

/// The text of THIRD-PARTY-NOTICES.txt in a build that did not run `pnpm notices`. The release workflow refuses a
/// build that ships this text.
const NOTICES_PLACEHOLDER: &str =
	"THIRD-PARTY-NOTICES.txt was not generated for this build. Run `pnpm notices` in apps/client.\n";

/// `tauri build` writes the notices first (`beforeBuildCommand`). Tauri needs the resource file in each build, so
/// a `cargo` build or `tauri dev` gets a placeholder.
fn ensure_notices() {
	let path = std::path::Path::new("THIRD-PARTY-NOTICES.txt");
	if !path.exists() {
		std::fs::write(path, NOTICES_PLACEHOLDER).expect("write the placeholder of THIRD-PARTY-NOTICES.txt");
	}
}

fn main() {
	check_update_config();
	ensure_notices();
	let commands: &'static [&'static str] = Box::leak([SHELL_COMMANDS, BRIDGE_COMMANDS].concat().into_boxed_slice());
	tauri_build::try_build(
		tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(commands)),
	)
	.expect("the Tauri build step failed");
}

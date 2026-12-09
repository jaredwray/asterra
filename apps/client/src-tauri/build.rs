//! Generates the ACL permissions of the app commands. A workspace capability allows only the `bridge_*` commands.
//! The shell capability (`capabilities/shell.json`) allows the shell commands.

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
];

const BRIDGE_COMMANDS: &[&str] = &[
	"bridge_info",
	"bridge_set_badge",
	"bridge_notify",
	"bridge_show_workspaces",
	"bridge_workspaces",
	"bridge_switch_workspace",
];

fn main() {
	let commands: &'static [&'static str] = Box::leak([SHELL_COMMANDS, BRIDGE_COMMANDS].concat().into_boxed_slice());
	tauri_build::try_build(
		tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(commands)),
	)
	.expect("the Tauri build step failed");
}

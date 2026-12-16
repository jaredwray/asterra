import type { NativePlatform } from "@asterra/contracts/native-bridge";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** One saved workspace, as the Rust core gives it to the shell. */
export interface WorkspaceView {
	id: string;
	origin: string;
	host: string;
	nickname: string | null;
	display_name: string;
}

/** The result of a host check. `token` names the check for `workspaceAdd`. */
export interface HostCheck {
	typed_host: string;
	final_host: string;
	/** True when the host moved to a different hostname. The person must confirm the new hostname. */
	needs_confirm: boolean;
	token: string;
}

export interface AppSettings {
	lock_enabled: boolean;
	lock_after_secs: number;
	close_to_tray: boolean;
	/** Desktop only. The operating system keeps it, not the list of the app. */
	start_at_login: boolean;
	/** The automatic update checks: 30 seconds after the start, then each day. */
	update_check: boolean;
	update_channel: UpdateChannel;
}

export type UpdateChannel = "stable" | "preview";

/** What the updater of the app does now (`src-tauri/src/update.rs`). */
export type UpdatePhase =
	| { kind: "idle" }
	| { kind: "checking" }
	| { kind: "current" }
	| { kind: "available"; version: string; notes: string | null }
	| { kind: "downloading"; version: string; notes: string | null; done: number; total: number | null }
	| { kind: "error"; message: string };

export interface UpdateStatus {
	/** False when this build has no update host or no update key, and on a phone. */
	available_in_build: boolean;
	check: boolean;
	channel: UpdateChannel;
	phase: UpdatePhase;
	/** True when the shell shows the update notice. "Later" hides it for 7 days. */
	notice: boolean;
	last_check_ms: number | null;
}

export type LockState = "disabled" | "locked" | "unlocked";

export interface LockStatus {
	state: LockState;
	/** False when the device has no biometric now. Then the person cannot turn the lock on. A lock that is on stays on. */
	supported: boolean;
}

export interface AppInfo {
	version: string;
	platform: NativePlatform;
}

/** The lock timeouts that the Rust core accepts (`LOCK_AFTER_CHOICES`), in seconds. */
export const LOCK_AFTER_CHOICES: readonly { value: number; label: string }[] = [
	{ value: 0, label: "Immediately" },
	{ value: 60, label: "After 1 minute" },
	{ value: 300, label: "After 5 minutes" },
	{ value: 900, label: "After 15 minutes" },
	{ value: 3600, label: "After 1 hour" },
];

/**
 * The shell commands of the Rust core (`apps/client/README.md` › The shell). The core checks that each call comes
 * from the shell window. A test gives a fake.
 */
export interface Native {
	workspacesList(): Promise<WorkspaceView[]>;
	workspaceCheck(host: string): Promise<HostCheck>;
	workspaceAdd(token: string, confirmedHost: string | null, nickname: string | null): Promise<WorkspaceView>;
	workspaceRemove(id: string): Promise<void>;
	workspaceRename(id: string, nickname: string | null): Promise<WorkspaceView>;
	workspacesReorder(ids: string[]): Promise<WorkspaceView[]>;
	workspaceOpen(id: string): Promise<void>;
	settingsGet(): Promise<AppSettings>;
	settingsSet(settings: AppSettings): Promise<AppSettings>;
	lockStatus(): Promise<LockStatus>;
	lockUnlock(): Promise<LockStatus>;
	lockNow(): Promise<LockStatus>;
	appInfo(): Promise<AppInfo>;
	updateStatus(): Promise<UpdateStatus>;
	/** "Check now". It asks also when the automatic checks are off. */
	updateCheck(): Promise<UpdateStatus>;
	/** Downloads, verifies and installs the update, then starts the new version. The core refuses it while locked. */
	updateInstall(): Promise<void>;
	updateLater(): Promise<UpdateStatus>;
	/** Calls `listener` when the update state changes. Then the shell reads `updateStatus` again. */
	onUpdateChanged(listener: () => void): () => void;
	/** Calls `listener` when the lock state changes, for example after the app was in the background. */
	onLockChanged(listener: (status: LockStatus) => void): () => void;
	/** Calls `listener` when a workspace window asks for the list (`showWorkspaces` of the bridge). */
	onShowList(listener: () => void): () => void;
	/** A workspace did not load and has no saved app. The payload is the id of the workspace. */
	onCannotReach(listener: (id: string) => void): () => void;
}

/** The text of a failed command. The Rust core sends a sentence for the person. */
/**
 * The hint under a nickname field. On the desktop, the workspace bar of each workspace shows the nicknames, never
 * the hostnames (`apps/client/README.md` › F17).
 */
export const NICKNAME_HINT =
	"On a computer, the workspace bar shows this name in each of your workspaces. With no nickname, it shows a number.";

export function errorText(error: unknown): string {
	if (typeof error === "string" && error.length > 0) return error;
	if (error instanceof Error && error.message) return error.message;
	return "Something went wrong. Try again.";
}

function subscribe<T>(event: string, listener: (payload: T) => void): () => void {
	let stopped = false;
	let stop: (() => void) | undefined;
	void listen<T>(event, (message) => listener(message.payload)).then((unlisten) => {
		if (stopped) unlisten();
		else stop = unlisten;
	});
	return () => {
		stopped = true;
		stop?.();
	};
}

/** The commands of the Rust core through the Tauri IPC. */
export function tauriNative(): Native {
	return {
		workspacesList: () => invoke("workspaces_list"),
		workspaceCheck: (host) => invoke("workspace_check", { host }),
		workspaceAdd: (token, confirmedHost, nickname) => invoke("workspace_add", { token, confirmedHost, nickname }),
		workspaceRemove: (id) => invoke("workspace_remove", { id }),
		workspaceRename: (id, nickname) => invoke("workspace_rename", { id, nickname }),
		workspacesReorder: (ids) => invoke("workspaces_reorder", { ids }),
		workspaceOpen: (id) => invoke("workspace_open", { id }),
		settingsGet: () => invoke("settings_get"),
		settingsSet: (settings) => invoke("settings_set", { settings }),
		lockStatus: () => invoke("lock_status"),
		lockUnlock: () => invoke("lock_unlock"),
		lockNow: () => invoke("lock_now"),
		appInfo: () => invoke("app_info"),
		updateStatus: () => invoke("update_status"),
		updateCheck: () => invoke("update_check"),
		updateInstall: () => invoke("update_install"),
		updateLater: () => invoke("update_later"),
		onUpdateChanged: (listener) => subscribe<null>("update-changed", () => listener()),
		onLockChanged: (listener) => subscribe<LockStatus>("lock-changed", listener),
		onShowList: (listener) => subscribe<null>("show-list", () => listener()),
		onCannotReach: (listener) => subscribe<string>("cannot-reach", listener),
	};
}

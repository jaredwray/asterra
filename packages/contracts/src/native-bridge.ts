import { z } from "./zod.ts";

/**
 * The native bridge of the Asterra app (`apps/client/README.md` › The bridge). The app defines
 * `window.__ASTERRA_NATIVE__` in the top frame of a workspace webview. The web app uses the bridge only when it
 * exists. The Rust core finds the workspace from the webview, never from these arguments.
 */
export const NATIVE_BRIDGE_GLOBAL = "__ASTERRA_NATIVE__";
export const NATIVE_BRIDGE_VERSION = 1;

/** The app sends this DOM event to the window when the person clicks a notification of this workspace. */
export const NATIVE_OPEN_EVENT = "asterra-native-open";

export const NativePlatform = z.enum(["macos", "windows", "linux", "ios", "android"]);
export type NativePlatform = z.infer<typeof NativePlatform>;

/** True for a platform where the app shows desktop notifications from the events socket. */
export function isDesktopPlatform(platform: NativePlatform): boolean {
	return platform === "macos" || platform === "windows" || platform === "linux";
}

/** The answer of `info()`. `device_id` is the id of the socket push transport of this workspace on this device. */
export const NativeInfo = z.object({
	bridge: z.literal(NATIVE_BRIDGE_VERSION),
	version: z.string().max(64),
	platform: NativePlatform,
	locked: z.boolean(),
	device_id: z.string().regex(/^[0-9a-f]{32}$/),
});
export type NativeInfo = z.infer<typeof NativeInfo>;

/** The arguments of `notify()`. The app puts the name of the workspace in front of the title. */
export const NativeNotify = z.object({
	tag: z.string().min(1).max(128),
	title: z.string().min(1).max(200),
	body: z.string().max(500),
	path: z.string().min(1).max(200),
});
export type NativeNotify = z.infer<typeof NativeNotify>;

/** The answer of `notify()`. */
export const NativeNotifyResult = z.object({
	result: z.enum(["show", "duplicate", "rate_limited", "invalid", "unsupported"]),
});
export type NativeNotifyResult = z.infer<typeof NativeNotifyResult>;

/**
 * The app sends this DOM event, with no detail, when the answer of `workspaces()` can change: a workspace was
 * added, removed, renamed or moved, an unread dot changed, or the lock changed. The page then calls `workspaces()`
 * again. A new command does not change `NATIVE_BRIDGE_VERSION`: a page treats a refused command as not available.
 */
export const NATIVE_WORKSPACES_EVENT = "asterra-native-workspaces";

/** The opaque key of a rail entry: 16 lowercase hex characters. */
const RailKey = z.string().regex(/^[0-9a-f]{16}$/);

/**
 * One entry of the workspace rail (`workspaces()`). It holds no hostname, no origin and no id of the store.
 * `key` is valid only for the page that got it, until the app stops. `name` is the nickname that the person set
 * on this device, or null. The store keeps at most 40 characters, which is at most 80 UTF-16 units.
 */
export const NativeWorkspace = z.object({
	key: RailKey,
	name: z.string().min(1).max(80).nullable(),
	current: z.boolean(),
	unread: z.boolean(),
});
export type NativeWorkspace = z.infer<typeof NativeWorkspace>;

/** The answer of `workspaces()`. The app keeps at most 32 workspaces. */
export const NativeWorkspaces = z.object({ workspaces: z.array(NativeWorkspace).max(32) });
export type NativeWorkspaces = z.infer<typeof NativeWorkspaces>;

/** The arguments of `switchWorkspace()`. */
export const NativeSwitchWorkspace = z.object({ key: RailKey });
export type NativeSwitchWorkspace = z.infer<typeof NativeSwitchWorkspace>;

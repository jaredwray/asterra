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

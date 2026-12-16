import {
	NATIVE_BRIDGE_GLOBAL,
	NATIVE_BRIDGE_VERSION,
	NATIVE_LOCK_EVENT,
	NATIVE_OPEN_EVENT,
	NATIVE_WORKSPACES_EVENT,
	NativeInfo,
	type NativeNotify,
	NativeNotifyResult,
	type NativeOfflineSet,
	NativeOfflineState,
	type NativeWorkspace,
	NativeWorkspaces,
} from "@asterra/contracts";

/**
 * The native bridge of the Asterra app (`apps/client/README.md` › The bridge). The app defines
 * `window.__ASTERRA_NATIVE__` in the top frame of a workspace webview. In a browser it does not exist, and each
 * function here does nothing. The Rust core finds the workspace from the webview, so no call names a workspace.
 */
interface RawBridge {
	v: number;
	invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
}

export interface NativeBridge {
	info(): Promise<NativeInfo>;
	setBadge(count: number): Promise<void>;
	notify(input: NativeNotify): Promise<NativeNotifyResult["result"]>;
	/** Opens the list of workspaces of the app. */
	showWorkspaces(): Promise<void>;
	/** The entries of the workspace rail. An app with no rail (an older app, a phone, a locked app) refuses it. */
	workspaces(): Promise<NativeWorkspace[]>;
	/** Shows the workspace of a rail entry in the place of this window. */
	switchWorkspace(key: string): Promise<void>;
	/**
	 * The choice and the key of offline mode (`apps/client/README.md` › Offline mode). Both refuse a locked app and
	 * an older app that does not have them.
	 */
	offline: {
		get(): Promise<NativeOfflineState>;
		set(input: NativeOfflineSet): Promise<NativeOfflineState>;
	};
}

/** Wraps a raw bridge object. A test passes a fake. */
export function wrapBridge(raw: RawBridge): NativeBridge {
	return {
		async info() {
			return NativeInfo.parse(await raw.invoke("info"));
		},
		async setBadge(count) {
			await raw.invoke("set_badge", { count: Math.max(0, Math.floor(count)) });
		},
		async notify(input) {
			return NativeNotifyResult.parse(await raw.invoke("notify", { input })).result;
		},
		async showWorkspaces() {
			await raw.invoke("show_workspaces");
		},
		async workspaces() {
			return NativeWorkspaces.parse(await raw.invoke("workspaces")).workspaces;
		},
		async switchWorkspace(key) {
			await raw.invoke("switch_workspace", { key });
		},
		offline: {
			async get() {
				return NativeOfflineState.parse(await raw.invoke("offline_get"));
			},
			async set(input) {
				return NativeOfflineState.parse(await raw.invoke("offline_set", { input }));
			},
		},
	};
}

let cached: NativeBridge | null | undefined;

/** The bridge of the app, or null in a browser. */
export function nativeBridge(): NativeBridge | null {
	if (cached !== undefined) return cached;
	const raw = (globalThis as Record<string, unknown>)[NATIVE_BRIDGE_GLOBAL] as RawBridge | undefined;
	cached = raw && raw.v === NATIVE_BRIDGE_VERSION && typeof raw.invoke === "function" ? wrapBridge(raw) : null;
	return cached;
}

const ROOM_ID = /^(rm|dm)_[A-Za-z0-9_-]+$/;
const SEQ = /^[1-9]\d{0,15}$/;

/**
 * True for a path that a notification can open: the paths that `public/chat-push.js` builds. The Rust core,
 * and later Swift and Kotlin, check the same vectors in `fixtures/client/deep-link-paths.json`.
 */
export function isDeepLinkPath(path: string): boolean {
	const parts = path.split("/");
	if (parts[0] !== "") return false;
	const seq = (value: string | undefined) =>
		value !== undefined && SEQ.test(value) && Number.isSafeInteger(Number(value));
	if (parts[1] === "chat" && ROOM_ID.test(parts[2] ?? "")) {
		if (parts.length === 4) return seq(parts[3]);
		if (parts.length === 5) return seq(parts[3]) && seq(parts[4]);
		return false;
	}
	if (parts.length === 4 && parts[1] === "calendar" && parts[2] === "week") return isRealDate(parts[3] ?? "");
	return false;
}

function isRealDate(value: string): boolean {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!match) return false;
	const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
	const date = new Date(Date.UTC(year, month - 1, day));
	return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/**
 * Calls `listener` with the path of a notification that the person clicked in the app. A path that is not a deep
 * link path is ignored.
 */
export function onNativeOpen(listener: (path: string) => void): () => void {
	const handle = (event: Event) => {
		const path = (event as CustomEvent<{ path?: unknown }>).detail?.path;
		if (typeof path === "string" && isDeepLinkPath(path)) listener(path);
	};
	window.addEventListener(NATIVE_OPEN_EVENT, handle);
	return () => window.removeEventListener(NATIVE_OPEN_EVENT, handle);
}

/** Calls `listener` when the app says that the answer of `workspaces()` can be different. The event has no data. */
export function onNativeWorkspaces(listener: () => void): () => void {
	window.addEventListener(NATIVE_WORKSPACES_EVENT, listener);
	return () => window.removeEventListener(NATIVE_WORKSPACES_EVENT, listener);
}

/** Calls `listener` after the app is unlocked. A page then calls `offline.get()` again. The event has no data. */
export function onNativeLock(listener: () => void): () => void {
	window.addEventListener(NATIVE_LOCK_EVENT, listener);
	return () => window.removeEventListener(NATIVE_LOCK_EVENT, listener);
}

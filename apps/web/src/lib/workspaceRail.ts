import type { NativeWorkspace } from "@asterra/contracts";
import type { NativeBridge } from "./nativeBridge.ts";

/**
 * The model of the workspace rail of the Asterra app (`apps/client/README.md` › F17). The app gives each entry a
 * key, the nickname, `current` and an unread dot. It gives no hostname of a different workspace. This module has
 * no DOM: the hook passes the event subscription, so the tests run in node.
 */

/** The wait after an event before the rail loads again. Many events in this time give one load. */
export const RAIL_RELOAD_DELAY_MS = 150;

export interface WorkspaceRailOptions {
	bridge: Pick<NativeBridge, "workspaces">;
	/** Subscribes to the event of the app, and returns the unsubscribe function. */
	subscribe(listener: () => void): () => void;
	/** Gets the entries, or null when the app has no rail now (an older app, a phone, a locked app). */
	onChange(entries: NativeWorkspace[] | null): void;
	delayMs?: number;
}

/** Loads the rail, and loads it again after each event of the app. Returns the stop function. */
export function startWorkspaceRail({
	bridge,
	subscribe,
	onChange,
	delayMs = RAIL_RELOAD_DELAY_MS,
}: WorkspaceRailOptions): () => void {
	let stopped = false;
	let latest = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const load = () => {
		const call = ++latest;
		bridge.workspaces().then(
			(entries) => {
				if (!stopped && call === latest) onChange(entries);
			},
			() => {
				if (!stopped && call === latest) onChange(null);
			},
		);
	};
	const unsubscribe = subscribe(() => {
		if (timer !== undefined) clearTimeout(timer);
		timer = setTimeout(() => {
			timer = undefined;
			load();
		}, delayMs);
	});
	load();
	return () => {
		stopped = true;
		if (timer !== undefined) clearTimeout(timer);
		unsubscribe();
	};
}

/** True when the rail shows: 2 or more workspaces, and exactly one of them is this page. */
export function railVisible(entries: readonly NativeWorkspace[] | null): entries is NativeWorkspace[] {
	return entries !== null && entries.length >= 2 && entries.filter((entry) => entry.current).length === 1;
}

/**
 * The name of an entry. The app gives no hostname of a different workspace, so an entry with no nickname gets a
 * number. The entry of this page can use the hostname of this page, which the page knows already.
 */
export function entryLabel(entry: NativeWorkspace, index: number, ownHost: string): string {
	if (entry.name !== null) return entry.name;
	return entry.current && ownHost !== "" ? ownHost : `Workspace ${index + 1}`;
}

/** One or two letters for the button. It counts code points, so a character outside the BMP stays whole. */
export function entryInitials(label: string): string {
	const words = label.split(/[\s.\-_]+/).filter((word) => word !== "");
	const first = (word: string | undefined) => (word === undefined ? "" : (Array.from(word)[0] ?? ""));
	if (/^Workspace \d+$/.test(label)) return label.slice("Workspace ".length);
	const initials = words.length >= 2 ? first(words[0]) + first(words[1]) : Array.from(label).slice(0, 2).join("");
	return initials.toUpperCase();
}

/** The widths at which the page draws the rail. At 900px and below, `styles.css` hides it (the drawer layout). */
export const RAIL_MEDIA = "(min-width: 901px)";

/**
 * The index of the shortcut Command (macOS) or Control + 1 to 9, or null. Shift and Alt make a different shortcut.
 * An event that a different handler used (`defaultPrevented`), or that is part of a text composition
 * (`isComposing`), is not a shortcut.
 */
export function shortcutIndex(
	event: Pick<
		KeyboardEvent,
		"key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "defaultPrevented" | "isComposing"
	>,
	mac: boolean,
): number | null {
	if (event.defaultPrevented || event.isComposing) return null;
	if (event.shiftKey || event.altKey) return null;
	if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return null;
	if (!/^[1-9]$/.test(event.key)) return null;
	return Number(event.key) - 1;
}

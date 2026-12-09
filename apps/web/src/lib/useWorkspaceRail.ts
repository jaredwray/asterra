import type { NativeWorkspace } from "@asterra/contracts";
import { useEffect, useState } from "react";
import { nativeBridge, onNativeWorkspaces } from "./nativeBridge.ts";
import { RAIL_MEDIA, railVisible, shortcutIndex, startWorkspaceRail } from "./workspaceRail.ts";

export interface WorkspaceRailState {
	entries: NativeWorkspace[];
	switchTo(key: string): void;
	showAll(): void;
}

/**
 * The workspace rail of the Asterra app: the entries, and the switch. Null in a browser, on a phone, in an older
 * app, while the app is locked, and with fewer than 2 workspaces. While the rail shows, Command (macOS) or
 * Control + 1 to 9 switches to an entry. At 900px and below, CSS hides the rail, and the shortcut does nothing.
 */
export function useWorkspaceRail(): WorkspaceRailState | null {
	const [entries, setEntries] = useState<NativeWorkspace[] | null>(null);

	useEffect(() => {
		const bridge = nativeBridge();
		if (!bridge) return;
		return startWorkspaceRail({ bridge, subscribe: onNativeWorkspaces, onChange: setEntries });
	}, []);

	const visible = railVisible(entries);
	useEffect(() => {
		if (!visible || !entries) return;
		const bridge = nativeBridge();
		if (!bridge) return;
		const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
		function onKeyDown(event: KeyboardEvent) {
			// The width can change after this effect starts, so read it for each key.
			if (!window.matchMedia(RAIL_MEDIA).matches) return;
			const index = shortcutIndex(event, mac);
			const entry = index === null ? undefined : entries?.[index];
			if (!entry) return;
			event.preventDefault();
			if (!entry.current) void bridge?.switchWorkspace(entry.key).catch(() => {});
		}
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [visible, entries]);

	if (!visible || !entries) return null;
	return {
		entries,
		// A refused switch (the rate limit, no focus) changes nothing on the page.
		switchTo: (key) =>
			void nativeBridge()
				?.switchWorkspace(key)
				.catch(() => {}),
		showAll: () =>
			void nativeBridge()
				?.showWorkspaces()
				.catch(() => {}),
	};
}

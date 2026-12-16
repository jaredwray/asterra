import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SessionContext } from "../src/features/auth/session.tsx";
import { setOfflineStatus } from "../src/offline/status.ts";
import { useOfflineMode } from "../src/offline/useOfflineMode.ts";
import { ADA, whoamiOf } from "./offlineFakes.ts";

// React needs this flag to run act() outside a test framework of its own.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const stopWatch = vi.fn();
const startVersionWatch = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/versionWatch.ts", () => ({ startVersionWatch }));
// The app with offline mode off for this device: each sync gives `on: false`.
vi.mock("../src/offline/mode.ts", () => ({
	offlineMode: () => ({ sync: async () => ({ allowed: true, on: false, saved: false }) }),
}));

function Probe() {
	useOfflineMode();
	return null;
}

it("starts and stops the version rules at once when the person changes offline mode in the settings", async () => {
	startVersionWatch.mockReturnValue(stopWatch);
	const entry = document.createElement("script");
	entry.type = "module";
	entry.setAttribute("src", "/assets/index-a.js");
	document.head.append(entry);
	const root = createRoot(document.createElement("div"));
	await act(async () => {
		root.render(
			<SessionContext.Provider value={{ whoami: whoamiOf(ADA), signOut: async () => {}, refresh: async () => {} }}>
				<Probe />
			</SessionContext.Provider>,
		);
	});
	expect(startVersionWatch).not.toHaveBeenCalled();
	// The settings write the status after a turn-on. No sync of the shell runs between.
	await act(async () => setOfflineStatus({ allowed: true, on: true, saved: false }));
	expect(startVersionWatch).toHaveBeenCalledOnce();
	expect(stopWatch).not.toHaveBeenCalled();
	await act(async () => setOfflineStatus({ allowed: true, on: false, saved: false }));
	expect(stopWatch).toHaveBeenCalledOnce();
	await act(async () => root.unmount());
});

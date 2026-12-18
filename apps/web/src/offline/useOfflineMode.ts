import { useEffect, useState } from "react";
import { useSession } from "../features/auth/session.tsx";
import { onNativeLock } from "../lib/nativeBridge.ts";
import { currentEntryScript, newVersionAvailable } from "../lib/newVersion.ts";
import { hasOpenWork } from "../lib/openWork.ts";
import { onPrincipalEvent } from "../lib/principalSocket.ts";
import { startVersionWatch } from "../lib/versionWatch.ts";
import { connectionDown, onConnection } from "./connection.ts";
import { OFFLINE_LIMITS } from "./limits.ts";
import { offlineMode } from "./mode.ts";
import { setOfflineStatus, useOfflineStatus } from "./status.ts";

/** While the server does not answer, the app asks again this often. */
const PROBE_MS = 30_000;

/**
 * Offline mode in the signed-in app. It reads the setting of the organization and applies it at the start, at each
 * `hello` of the events socket, after an unlock, and each `syncIntervalMs` while the window shows. After each sync
 * with offline mode on, the read-ahead runs (`dataSync.ts`). While the server does not answer, a sync also runs on
 * `online`, on the focus and each 30 s: the first answer ends the offline state. While offline mode is on, it runs
 * the version rules. Returns true when this window shows "New version available".
 *
 * `on` comes from the shared status. Thus a choice of the person in the settings starts or stops the version rules
 * at once, not at the next sync.
 */
export function useOfflineMode(): boolean {
	const { whoami } = useSession();
	const on = useOfflineStatus()?.on === true;
	const [newVersion, setNewVersion] = useState(false);

	useEffect(() => {
		const offline = offlineMode();
		if (!offline) return;
		let stopped = false;
		const sync = () =>
			void offline.sync(whoami).then(
				(status) => {
					if (stopped) return;
					setOfflineStatus(status);
					// The read-ahead is a chunk of its own: a browser never loads it.
					if (status.on) void import("./dataSync.ts").then((module) => module.dataSync().run());
				},
				// A locked app or no network: the next sync tries again.
				() => {},
			);
		sync();
		const stopHello = onPrincipalEvent((event) => {
			if (event.type === "hello") sync();
		});
		const stopLock = onNativeLock(sync);
		const visible = () => document.visibilityState === "visible";
		const timer = window.setInterval(() => {
			if (visible()) sync();
		}, OFFLINE_LIMITS.syncIntervalMs);
		// While the server does not answer, a sync is the probe: its read of the setting goes to the server.
		const probe = () => {
			if (connectionDown()) sync();
		};
		let probeTimer: number | undefined;
		const stopConnection = onConnection(() => {
			window.clearInterval(probeTimer);
			probeTimer = connectionDown() ? window.setInterval(probe, PROBE_MS) : undefined;
		});
		window.addEventListener("online", probe);
		window.addEventListener("focus", probe);
		return () => {
			stopped = true;
			stopHello();
			stopLock();
			stopConnection();
			window.clearInterval(timer);
			window.clearInterval(probeTimer);
			window.removeEventListener("online", probe);
			window.removeEventListener("focus", probe);
		};
	}, [whoami]);

	// The status of this session does not stay for the next session.
	useEffect(() => () => setOfflineStatus(null), []);

	useEffect(() => {
		const offline = offlineMode();
		const current = currentEntryScript();
		if (!on || !offline || !current) return;
		return startVersionWatch({
			check: () => newVersionAvailable(current),
			visible: () => document.visibilityState === "visible",
			openWork: hasOpenWork,
			reload: () => window.location.reload(),
			onNotice: () => setNewVersion(true),
			// The service worker downloads the files of the new build next to the files of this build.
			keepNewVersion: async () => (await offline.sync(whoami)).saved,
			onHello: (listener) =>
				onPrincipalEvent((event) => {
					if (event.type === "hello") listener();
				}),
			target: window,
			visibility: document,
		});
	}, [on, whoami]);

	return newVersion;
}

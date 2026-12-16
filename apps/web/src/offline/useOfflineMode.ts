import { useEffect, useState } from "react";
import { useSession } from "../features/auth/session.tsx";
import { onNativeLock } from "../lib/nativeBridge.ts";
import { currentEntryScript, newVersionAvailable } from "../lib/newVersion.ts";
import { hasOpenWork } from "../lib/openWork.ts";
import { onPrincipalEvent } from "../lib/principalSocket.ts";
import { startVersionWatch } from "../lib/versionWatch.ts";
import { offlineMode } from "./mode.ts";
import { setOfflineStatus, useOfflineStatus } from "./status.ts";

/**
 * Offline mode in the signed-in app. It reads the setting of the organization and applies it at the start, at each
 * `hello` of the events socket and after an unlock. While offline mode is on, it runs the version rules. Returns
 * true when this window shows "New version available".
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
				},
				// A locked app or no network: the next sync tries again.
				() => {},
			);
		sync();
		const stopHello = onPrincipalEvent((event) => {
			if (event.type === "hello") sync();
		});
		const stopLock = onNativeLock(sync);
		return () => {
			stopped = true;
			stopHello();
			stopLock();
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

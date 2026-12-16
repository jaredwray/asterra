import { useCallback, useEffect, useState } from "react";
import type { LockStatus, Native } from "./native.ts";
import { AddWorkspace } from "./screens/AddWorkspace.tsx";
import { CannotReach } from "./screens/CannotReach.tsx";
import { LockScreen } from "./screens/LockScreen.tsx";
import { Settings } from "./screens/Settings.tsx";
import { UpdateNotice } from "./screens/UpdateNotice.tsx";
import { WorkspaceList } from "./screens/WorkspaceList.tsx";

export type Screen = "list" | "add" | "settings";

/** The hash of the "Cannot reach" screen of a workspace. The id of a workspace is 16 lowercase hex characters. */
const UNREACHABLE = /^#\/unreachable\/([0-9a-f]{16})$/;

function screenOf(hash: string): Screen | { unreachable: string } {
	const unreachable = UNREACHABLE.exec(hash)?.[1];
	if (unreachable) return { unreachable };
	if (hash === "#/add") return "add";
	if (hash === "#/settings") return "settings";
	return "list";
}

/** Goes to a screen of the shell. The shell uses the hash, so a reload stays on the same screen. */
export function go(screen: Screen): void {
	window.location.hash = screen === "list" ? "#/" : `#/${screen}`;
}

/**
 * The shell of the Asterra app: the list of workspaces, the add flow, the settings and the lock screen. While the
 * app is locked, the shell shows only the lock screen, with no update notice. The workspace windows show their own
 * cover.
 */
export function App({ native }: { native: Native }) {
	const [screen, setScreen] = useState(() => screenOf(window.location.hash));
	const [lock, setLock] = useState<LockStatus | null>(null);

	useEffect(() => {
		const onHash = () => setScreen(screenOf(window.location.hash));
		window.addEventListener("hashchange", onHash);
		return () => window.removeEventListener("hashchange", onHash);
	}, []);

	useEffect(() => {
		let stopped = false;
		// An event is newer than the first answer. The answer must not write over it.
		let changed = false;
		const stopLock = native.onLockChanged((status) => {
			changed = true;
			setLock(status);
		});
		void native.lockStatus().then(
			(status) => {
				if (!stopped && !changed) setLock(status);
			},
			// Without an answer, the shell stays locked. The person can try to unlock.
			() => {
				if (!stopped && !changed) setLock({ state: "locked", supported: true });
			},
		);
		const stopList = native.onShowList(() => go("list"));
		const stopReach = native.onCannotReach((id) => {
			window.location.hash = `#/unreachable/${id}`;
		});
		return () => {
			stopped = true;
			stopLock();
			stopList();
			stopReach();
		};
	}, [native]);

	const unlocked = useCallback((status: LockStatus) => setLock(status), []);

	if (lock === null) return null;
	if (lock.state === "locked") return <LockScreen native={native} onUnlocked={unlocked} />;
	return (
		<div className="shell">
			<header className="shell-header">
				<h1 className="shell-brand">Asterra</h1>
				<nav aria-label="Main">
					<a href="#/" aria-current={screen === "list" ? "page" : undefined}>
						Workspaces
					</a>
					<a href="#/settings" aria-current={screen === "settings" ? "page" : undefined}>
						Settings
					</a>
				</nav>
			</header>
			<main className="shell-main">
				<UpdateNotice native={native} />
				{typeof screen === "object" && <CannotReach native={native} id={screen.unreachable} />}
				{screen === "list" && <WorkspaceList native={native} />}
				{screen === "add" && <AddWorkspace native={native} />}
				{screen === "settings" && <Settings native={native} lock={lock} onLockChanged={setLock} />}
			</main>
		</div>
	);
}

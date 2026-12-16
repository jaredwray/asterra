import { useEffect } from "react";
import type { Whoami } from "../features/auth/session.tsx";
import { setPageTitle } from "../lib/pageTitle.ts";
import { NativeWorkspacesLink } from "./NativeWorkspacesLink.tsx";

/** The time of the last sync, for the offline banner. */
export function syncedText(syncedAt: number, now = Date.now()): string {
	const date = new Date(syncedAt);
	const sameDay = new Date(now).toDateString() === date.toDateString();
	return sameDay
		? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
		: date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/**
 * The start of the Asterra app with no network (offline mode, phase 4). It shows the person of the saved answer of
 * `account.whoami` and the offline banner. Phase 4 saves no page, so each page shows "Not available offline". The
 * app connects again by itself when the network comes back.
 */
export function OfflineStart({ whoami, syncedAt, onRetry }: { whoami: Whoami; syncedAt: number; onRetry: () => void }) {
	useEffect(() => {
		setPageTitle("Offline – Asterra");
	}, []);
	return (
		<main className="boot offline-start">
			<p className="offline-banner" role="status">
				You are offline. Last sync: {syncedText(syncedAt)}.
			</p>
			<h1 className="boot-title">Not available offline</h1>
			<p>
				You are signed in as {whoami.principal.display_name} ({whoami.principal.address}). This page is not saved on
				this device. It shows when the network comes back.
			</p>
			<button type="button" className="button button-primary" onClick={onRetry}>
				Try again
			</button>
			<NativeWorkspacesLink />
		</main>
	);
}

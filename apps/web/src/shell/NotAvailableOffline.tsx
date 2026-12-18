import { useEffect } from "react";
import { useSession } from "../features/auth/session.tsx";
import { setPageTitle } from "../lib/pageTitle.ts";
import { NativeWorkspacesLink } from "./NativeWorkspacesLink.tsx";

/**
 * A page that offline mode does not save, at a start with no network. Mail, Chat, Calendar, Drive, Docs and Sheets
 * show their saved data. Each other page shows this. The app connects again by itself.
 */
export function NotAvailableOffline({ onRetry }: { onRetry: () => void }) {
	const { whoami } = useSession();
	useEffect(() => {
		setPageTitle("Offline – Asterra");
	}, []);
	return (
		<main id="main" className="page-main offline-page" tabIndex={-1}>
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

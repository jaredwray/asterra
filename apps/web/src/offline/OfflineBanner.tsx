/** The time of the last sync, for the offline banner and the saved mark. */
export function syncedText(syncedAt: number, now = Date.now()): string {
	const date = new Date(syncedAt);
	const sameDay = new Date(now).toDateString() === date.toDateString();
	return sameDay
		? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
		: date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** The banner of the app while the server does not answer and offline mode is on. */
export function OfflineBanner({ syncedAt }: { syncedAt: number | null }) {
	return (
		<p className="app-banner" role="status">
			{syncedAt === null ? "You are offline." : `You are offline. Last sync: ${syncedText(syncedAt)}.`}
		</p>
	);
}

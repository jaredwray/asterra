// The rules of Admin › Webhooks that do not need React: the scope of a capture, the time left, the merge of new rows
// and the note of a row without bodies.
import type { WebhookDelivery } from "@asterra/contracts";

/** The time that a live view polls after the end of a capture: the last queue batch can still write rows. */
export const LIVE_GRACE_MS = 30_000;

/** The time between two polls of a live view. */
export const LIVE_POLL_MS = 5_000;

/** The scope of a new capture from the filters of the list. The endpoint filter wins over the user filter. */
export function captureScope(principalId: string, endpointId: string): { principal_id?: string; endpoint_id?: string } {
	if (endpointId) return { endpoint_id: endpointId };
	if (principalId) return { principal_id: principalId };
	return {};
}

/** True while a live view polls: a capture runs until `until`, or it ended less than `LIVE_GRACE_MS` before `now`. */
export function isLive(until: string | null, now: number): boolean {
	return until !== null && Date.parse(until) + LIVE_GRACE_MS > now;
}

/** The time left of a capture, as a person reads it. */
export function remainingText(until: string, now: number): string {
	const minutes = Math.ceil((Date.parse(until) - now) / 60_000);
	if (minutes <= 1) return "less than one minute left";
	if (minutes < 120) return `${minutes} minutes left`;
	return `${Math.round(minutes / 60)} hours left`;
}

/** The name of a value of the days setting. */
export function daysLabel(days: number): string {
	if (days === 0) return "Off";
	return days === 1 ? "1 day" : `${days} days`;
}

/** The name of a duration of a capture. */
export function minutesLabel(minutes: number): string {
	if (minutes < 60) return `${minutes} minutes`;
	const hours = minutes / 60;
	return hours === 1 ? "1 hour" : `${hours} hours`;
}

/**
 * The rows of a live poll before the rows that show, newest first. A row that shows already stays once. Returns the
 * rows and the number of new rows.
 */
export function mergeNewer(
	shown: readonly WebhookDelivery[],
	newer: readonly WebhookDelivery[],
): { rows: WebhookDelivery[]; added: number } {
	const known = new Set(shown.map((row) => row.id));
	const fresh = newer.filter((row) => !known.has(row.id));
	return { rows: [...fresh, ...shown], added: fresh.length };
}

/** Why a row has no bodies, or null when it has them. */
export function bodyNote(delivery: Pick<WebhookDelivery, "request_body" | "captured">): string | null {
	if (delivery.request_body !== null) return null;
	return delivery.captured
		? "Asterra removed the bodies of this POST at the end of their time."
		: "Asterra keeps the bodies only during a capture.";
}

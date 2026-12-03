import type { WebhookDelivery } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import {
	bodyNote,
	captureScope,
	isLive,
	LIVE_GRACE_MS,
	mergeNewer,
	remainingText,
} from "../src/features/admin/webhookLogModel.ts";

const NOW = Date.parse("2026-12-03T12:00:00.000Z");

function row(id: number): WebhookDelivery {
	return { id } as WebhookDelivery;
}

describe("the webhook log model", () => {
	it("takes the scope of a capture from the filters, and the endpoint wins over the user", () => {
		expect(captureScope("", "")).toEqual({});
		expect(captureScope("usr_ada", "")).toEqual({ principal_id: "usr_ada" });
		// webhooks.start_capture refuses both ids, so the endpoint filter must replace the user filter.
		expect(captureScope("usr_ada", "whe_1")).toEqual({ endpoint_id: "whe_1" });
	});

	it("polls while a capture runs and for a short time after its end, so the last batch shows", () => {
		const until = new Date(NOW).toISOString();
		expect(isLive(null, NOW)).toBe(false);
		expect(isLive(until, NOW - 1)).toBe(true);
		expect(isLive(until, NOW + LIVE_GRACE_MS - 1)).toBe(true);
		expect(isLive(until, NOW + LIVE_GRACE_MS)).toBe(false);
	});

	it("puts the new rows of a poll on top, once each, and counts only the new rows", () => {
		const shown = [row(5), row(4)];
		const { rows, added } = mergeNewer(shown, [row(7), row(6), row(5)]);
		expect(rows.map((delivery) => delivery.id)).toEqual([7, 6, 5, 4]);
		expect(added).toBe(2);
		expect(mergeNewer(shown, [])).toEqual({ rows: shown, added: 0 });
	});

	it("tells why a row has no bodies", () => {
		expect(bodyNote({ request_body: "{}", captured: true })).toBeNull();
		expect(bodyNote({ request_body: null, captured: false })).toBe("Asterra keeps the bodies only during a capture.");
		expect(bodyNote({ request_body: null, captured: true })).toBe(
			"Asterra removed the bodies of this POST at the end of their time.",
		);
	});

	it("shows the time left of a capture in minutes, then in hours", () => {
		const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
		expect(remainingText(at(0.5), NOW)).toBe("less than one minute left");
		expect(remainingText(at(14.2), NOW)).toBe("15 minutes left");
		expect(remainingText(at(240), NOW)).toBe("4 hours left");
	});
});

import { describe, expect, it } from "vitest";
import { sessionCheck } from "../src/features/meet/mediaSession.ts";

// A page makes a new media session when the server ended its session, for example after a change of the SFU app in
// Admin › Meet. A state that is older than the one that confirmed the session must not start a restart.
describe("the session check of a page", () => {
	it("confirms its session, and restarts when a newer state shows no session", () => {
		expect(sessionCheck(3, 0, 3, 10)).toEqual({ restart: false, confirmed: 10 });
		expect(sessionCheck(3, 10, null, 11)).toEqual({ restart: true, confirmed: 0 });
	});

	it("does nothing for an older state, before a confirmation, or with no session of its own", () => {
		// A state from before the new session arrives late.
		expect(sessionCheck(3, 10, null, 9)).toEqual({ restart: false, confirmed: 10 });
		// No state confirmed the session yet.
		expect(sessionCheck(3, 0, null, 12)).toEqual({ restart: false, confirmed: 0 });
		expect(sessionCheck(0, 0, null, 12)).toEqual({ restart: false, confirmed: 0 });
		// A different session of the server (a newer one of this page) is no reason to restart.
		expect(sessionCheck(3, 10, 4, 12)).toEqual({ restart: false, confirmed: 10 });
	});
});

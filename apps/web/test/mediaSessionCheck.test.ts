import { describe, expect, it } from "vitest";
import { screenLost, sessionCheck } from "../src/features/meet/mediaSession.ts";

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

// A page stops its screen share when the server stopped it: a different participant presents now. The state of the
// call comes on a socket, and the answer of the push comes on a request, so a state from before the push can come
// after the answer. Such a state must not stop a screen share that started a moment before.
describe("the screen share check of a page", () => {
	const sent = { id: "trk_screen", version: 10 };

	it("stops the screen share when a state from the push or later does not show the track", () => {
		expect(screenLost(sent, ["trk_audio", "trk_video"], 10)).toBe(true);
		expect(screenLost(sent, [], 14)).toBe(true);
	});

	it("keeps the screen share for a state that shows the track, an older state, or no screen share", () => {
		expect(screenLost(sent, ["trk_audio", "trk_screen"], 12)).toBe(false);
		// A state from before the push arrives late.
		expect(screenLost(sent, ["trk_audio"], 9)).toBe(false);
		expect(screenLost(null, ["trk_audio"], 12)).toBe(false);
	});
});

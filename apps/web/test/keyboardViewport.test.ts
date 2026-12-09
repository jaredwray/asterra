import { describe, expect, it } from "vitest";
import { visibleHeight } from "../src/lib/keyboardViewport.ts";

describe("visibleHeight", () => {
	it("gives the height above a keyboard that covers the page", () => {
		expect(visibleHeight(664, { height: 332, scale: 1 })).toBe(332);
	});

	it("gives null when the page shows in full", () => {
		expect(visibleHeight(664, { height: 664, scale: 1 })).toBeNull();
		// Chrome on Android hides its address bar: the visual viewport is then higher than the page.
		expect(visibleHeight(664, { height: 720, scale: 1 })).toBeNull();
		expect(visibleHeight(664, { height: 663.5, scale: 1 })).toBeNull();
	});

	it("does not see a pinch zoom as a keyboard", () => {
		expect(visibleHeight(664, { height: 332, scale: 2 })).toBeNull();
		// A zoom with the keyboard open keeps the height of the shell.
		expect(visibleHeight(664, { height: 166, scale: 2 })).toBe(332);
	});
});

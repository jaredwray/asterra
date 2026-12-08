import type { NativeWorkspace } from "@asterra/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { entryInitials, entryLabel, railVisible, shortcutIndex, startWorkspaceRail } from "../src/lib/workspaceRail.ts";

const entry = (key: string, name: string | null, current = false, unread = false): NativeWorkspace => ({
	key: key.padStart(16, "0"),
	name,
	current,
	unread,
});

/** A fake app: each `workspaces()` call waits until the test answers it, in any order. */
function fakeApp() {
	const pending: { resolve(value: NativeWorkspace[]): void; reject(reason: unknown): void }[] = [];
	let fire: () => void = () => {};
	const changes: (NativeWorkspace[] | null)[] = [];
	const unsubscribe = vi.fn();
	const stop = startWorkspaceRail({
		bridge: { workspaces: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) },
		subscribe: (listener) => {
			fire = listener;
			return unsubscribe;
		},
		onChange: (entries) => changes.push(entries),
		delayMs: 150,
	});
	return { pending, fire: () => fire(), changes, stop, unsubscribe };
}

describe("the rail loads", () => {
	afterEach(() => vi.useRealTimers());

	it("loads at start, gives null for a refusal, and loads once after many events", async () => {
		vi.useFakeTimers();
		const app = fakeApp();
		expect(app.pending).toHaveLength(1);
		app.pending[0]?.resolve([entry("a", "A", true), entry("b", "B")]);
		await vi.advanceTimersByTimeAsync(0);
		expect(app.changes).toEqual([[entry("a", "A", true), entry("b", "B")]]);

		// An older app answers "Unknown command", a locked app "The app is locked.": the rail goes away.
		app.fire();
		app.fire();
		app.fire();
		await vi.advanceTimersByTimeAsync(149);
		expect(app.pending).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(app.pending).toHaveLength(2);
		app.pending[1]?.reject(new Error("The app is locked."));
		await vi.advanceTimersByTimeAsync(0);
		expect(app.changes.at(-1)).toBeNull();
	});

	it("keeps the newest answer when an older answer arrives late, and stops", async () => {
		vi.useFakeTimers();
		const app = fakeApp();
		app.fire();
		await vi.advanceTimersByTimeAsync(150);
		app.pending[1]?.resolve([entry("new", "New", true), entry("b", "B")]);
		app.pending[0]?.resolve([entry("old", "Old", true), entry("b", "B")]);
		await vi.advanceTimersByTimeAsync(0);
		expect(app.changes).toEqual([[entry("new", "New", true), entry("b", "B")]]);

		app.fire();
		app.stop();
		await vi.advanceTimersByTimeAsync(500);
		expect(app.pending).toHaveLength(2);
		expect(app.unsubscribe).toHaveBeenCalledOnce();
	});
});

describe("the rail entries", () => {
	it("shows only with 2 or more entries and exactly one current entry", () => {
		expect(railVisible(null)).toBe(false);
		expect(railVisible([entry("a", null, true)])).toBe(false);
		expect(railVisible([entry("a", null, true), entry("b", null)])).toBe(true);
		expect(railVisible([entry("a", null), entry("b", null)])).toBe(false);
		expect(railVisible([entry("a", null, true), entry("b", null, true)])).toBe(false);
	});

	// The app sends no hostname of a different workspace, and the page must not make one up.
	it("names an entry by its nickname, the own hostname, or a number", () => {
		expect(entryLabel(entry("a", "Work"), 0, "own.example.com")).toBe("Work");
		expect(entryLabel(entry("a", null, true), 0, "own.example.com")).toBe("own.example.com");
		expect(entryLabel(entry("b", null), 1, "own.example.com")).toBe("Workspace 2");
		expect(entryInitials("Workspace 2")).toBe("2");
		expect(entryInitials("own.example.com")).toBe("OE");
		expect(entryInitials("acme")).toBe("AC");
		expect(entryInitials("\u{1D538}\u{1D539} team")).toBe("\u{1D538}T");
	});

	it("reads Command or Control + 1 to 9, and no other shortcut", () => {
		type Flag = "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "defaultPrevented" | "isComposing";
		const key = (k: string, mods: Partial<Record<Flag, boolean>> = {}) => ({
			key: k,
			metaKey: false,
			ctrlKey: false,
			shiftKey: false,
			altKey: false,
			defaultPrevented: false,
			isComposing: false,
			...mods,
		});
		expect(shortcutIndex(key("1", { metaKey: true }), true)).toBe(0);
		expect(shortcutIndex(key("9", { ctrlKey: true }), false)).toBe(8);
		expect(shortcutIndex(key("1", { ctrlKey: true }), true)).toBeNull();
		expect(shortcutIndex(key("1", { metaKey: true }), false)).toBeNull();
		expect(shortcutIndex(key("7", { metaKey: true, shiftKey: true }), true)).toBeNull();
		expect(shortcutIndex(key("0", { metaKey: true }), true)).toBeNull();
		expect(shortcutIndex(key("1"), true)).toBeNull();
		// A different handler used the event, or the person composes text with an input method.
		expect(shortcutIndex(key("1", { metaKey: true, defaultPrevented: true }), true)).toBeNull();
		expect(shortcutIndex(key("1", { ctrlKey: true, isComposing: true }), false)).toBeNull();
	});
});

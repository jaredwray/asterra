import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isDeepLinkPath, wrapBridge } from "../src/lib/nativeBridge.ts";

const vectors = JSON.parse(
	readFileSync(new URL("../../../fixtures/client/deep-link-paths.json", import.meta.url), "utf8"),
) as { valid: string[]; invalid: string[] };

describe("the deep link paths of the Asterra app", () => {
	// The Rust core checks the same vectors. A path that the web app accepts and the core refuses, or the other way,
	// gives a notification that opens nothing or a path that the server did not send.
	it("accepts each valid path and refuses each invalid path of the shared fixture", () => {
		expect(vectors.valid.filter((path) => !isDeepLinkPath(path))).toEqual([]);
		expect(vectors.invalid.filter((path) => isDeepLinkPath(path))).toEqual([]);
	});
});

describe("the bridge wrapper", () => {
	// The bridge is a boundary: the core answers with JSON. A wrong answer must fail, not reach the page.
	it("sends the command names of the core and checks the answers", async () => {
		const calls: [string, unknown][] = [];
		const answers: Record<string, unknown> = {
			info: { bridge: 1, version: "0.1.0", platform: "macos", locked: false, device_id: "a".repeat(32) },
			notify: { result: "rate_limited" },
			workspaces: { workspaces: [{ key: "0123456789abcdef", name: null, current: true, unread: false }] },
		};
		const bridge = wrapBridge({
			v: 1,
			invoke: async (command, args) => {
				calls.push([command, args]);
				return answers[command] ?? null;
			},
		});
		expect((await bridge.info()).platform).toBe("macos");
		await bridge.setBadge(-3.5);
		await bridge.setBadge(7.9);
		expect(await bridge.notify({ tag: "m1", title: "t", body: "b", path: "/chat/rm_a/1" })).toBe("rate_limited");
		await bridge.showWorkspaces();
		expect(await bridge.workspaces()).toEqual([{ key: "0123456789abcdef", name: null, current: true, unread: false }]);
		await bridge.switchWorkspace("0123456789abcdef");
		expect(calls).toEqual([
			["info", undefined],
			["set_badge", { count: 0 }],
			["set_badge", { count: 7 }],
			["notify", { input: { tag: "m1", title: "t", body: "b", path: "/chat/rm_a/1" } }],
			["show_workspaces", undefined],
			["workspaces", undefined],
			["switch_workspace", { key: "0123456789abcdef" }],
		]);
		answers.info = { bridge: 2, version: "0.1.0", platform: "macos", locked: false, device_id: "a".repeat(32) };
		await expect(bridge.info()).rejects.toThrow();
		// A field that the contract does not have, such as a hostname, does not reach the page.
		const known = { key: "0123456789abcdef", name: null, current: true, unread: false };
		answers.workspaces = { workspaces: [{ ...known, host: "other.example.com" }] };
		expect(await bridge.workspaces()).toEqual([known]);
		// An answer with a field of the wrong type gives an error.
		answers.workspaces = { workspaces: [{ ...known, unread: 3 }] };
		await expect(bridge.workspaces()).rejects.toThrow();
	});
});

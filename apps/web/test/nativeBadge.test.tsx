import { NATIVE_BRIDGE_GLOBAL } from "@asterra/contracts";
import { expect, it, vi } from "vitest";

// The Asterra app adds the unread counts of all workspaces on its icon. The app gets the count of a workspace
// only from this call of the page (apps/client/README.md › The bridge, `setBadge`).
it("sends the unread count of Chat to the app when the bridge exists", async () => {
	const calls: [string, unknown][] = [];
	vi.stubGlobal(NATIVE_BRIDGE_GLOBAL, {
		v: 1,
		invoke: async (command: string, args?: unknown) => {
			calls.push([command, args]);
			return null;
		},
	});
	const { setChatUnread } = await import("../src/lib/pageTitle.ts");
	setChatUnread(3);
	setChatUnread(0);
	await vi.waitFor(() =>
		expect(calls).toEqual([
			["set_badge", { count: 3 }],
			["set_badge", { count: 0 }],
		]),
	);
	vi.unstubAllGlobals();
});

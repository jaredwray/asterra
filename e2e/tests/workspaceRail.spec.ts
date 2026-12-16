import { expect, test } from "@playwright/test";
import { signIn } from "../support/chat.ts";

// The workspace rail of the Asterra app (apps/client/README.md, F17). The page gets a fake bridge, as the app
// defines it in a workspace webview. The fake records each command. Its info() says "ios", so the page starts no
// desktop notifications. The real app answers workspaces() only on a computer.
const FAKE_BRIDGE = () => {
	const state = {
		calls: [] as [string, unknown][],
		workspaces: [
			{ key: "000000000000000a", name: "Acme", current: true, unread: false },
			{ key: "000000000000000b", name: null, current: false, unread: true },
		],
	};
	(window as unknown as { __fake: typeof state }).__fake = state;
	Object.defineProperty(window, "__ASTERRA_NATIVE__", {
		value: Object.freeze({
			v: 1,
			invoke: (command: string, args?: unknown) => {
				state.calls.push([command, args]);
				if (command === "info")
					return Promise.resolve({
						bridge: 1,
						version: "0.1.0",
						platform: "ios",
						locked: false,
						device_id: "a".repeat(32),
					});
				if (command === "workspaces") return Promise.resolve({ workspaces: state.workspaces });
				return Promise.resolve(null);
			},
		}),
	});
};

test("the rail shows the workspaces of the app, switches and follows the changes", async ({ browser }) => {
	const context = await signIn(browser, "nadia");
	try {
		const page = await context.newPage();
		await page.addInitScript(FAKE_BRIDGE);
		await page.goto("/chat");
		const rail = page.getByRole("navigation", { name: "Workspaces" });
		await expect(rail.getByRole("button", { name: "Acme" })).toHaveAttribute("aria-current", "true");
		await expect(rail.getByRole("button", { name: "Workspace 2, unread" })).toBeVisible();
		// The workspace rail is at the left of the product rail.
		const products = page.getByRole("navigation", { name: "Products" });
		const [railBox, productsBox] = [await rail.boundingBox(), await products.boundingBox()];
		expect(railBox && productsBox && railBox.x + railBox.width <= productsBox.x + 1).toBe(true);

		await rail.getByRole("button", { name: "Workspace 2, unread" }).click();
		await page.keyboard.press("Control+2");
		await rail.getByRole("button", { name: "Add or manage workspaces" }).click();
		const calls = () =>
			page.evaluate(() => (window as unknown as { __fake: { calls: [string, unknown][] } }).__fake.calls);
		// The rail calls only these commands. The badge and offline mode call the bridge too.
		const railCalls = (all: [string, unknown][]) =>
			all.filter(([command]) => command !== "info" && command !== "set_badge" && !command.startsWith("offline_"));
		await expect
			.poll(async () => railCalls(await calls()))
			.toEqual([
				["workspaces", undefined],
				["switch_workspace", { key: "000000000000000b" }],
				["switch_workspace", { key: "000000000000000b" }],
				["show_workspaces", undefined],
			]);

		// The app adds a workspace and sends its event with no data. The page reads the list again.
		await page.evaluate(() => {
			const fake = (window as unknown as { __fake: { workspaces: unknown[] } }).__fake;
			fake.workspaces = [...fake.workspaces, { key: "000000000000000c", name: "Beta", current: false, unread: false }];
			window.dispatchEvent(new Event("asterra-native-workspaces"));
		});
		await expect(rail.getByRole("button", { name: "Beta" })).toBeVisible();
	} finally {
		await context.close();
	}
});

// After a switch, the window of the caller hides. A target with no session shows the sign-in page, which has no
// rail and no account menu. Its Workspaces button is the way back to the list.
test("the sign-in page in the app opens the workspace list", async ({ browser }) => {
	const context = await browser.newContext();
	try {
		const page = await context.newPage();
		await page.addInitScript(FAKE_BRIDGE);
		await page.goto("/");
		await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
		await page.getByRole("button", { name: "Workspaces" }).click();
		await expect
			.poll(() => page.evaluate(() => (window as unknown as { __fake: { calls: [string, unknown][] } }).__fake.calls))
			.toContainEqual(["show_workspaces", undefined]);
	} finally {
		await context.close();
	}
});

test("a browser page has no workspace rail", async ({ browser }) => {
	const context = await signIn(browser, "nadia");
	try {
		const page = await context.newPage();
		await page.goto("/chat");
		await expect(page.getByRole("navigation", { name: "Products" })).toBeVisible();
		await expect(page.getByRole("navigation", { name: "Workspaces" })).toHaveCount(0);
	} finally {
		await context.close();
	}
});

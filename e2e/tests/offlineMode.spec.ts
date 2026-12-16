import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { signIn } from "../support/chat.ts";
import { call } from "../support/docs.ts";

// Offline mode of the Asterra app, phase 4 (apps/client/README.md › Offline mode). The page gets a fake bridge, as
// the app defines it in a workspace webview. The fake keeps the state of the core in localStorage, so it stays
// across a reload, as the file of the core does.
const FAKE_BRIDGE = () => {
	const KEY = "e2e-fake-offline";
	const read = () => JSON.parse(localStorage.getItem(KEY) ?? '{"state":"off"}');
	const newKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
	Object.defineProperty(window, "__ASTERRA_NATIVE__", {
		value: Object.freeze({
			v: 1,
			invoke: (command: string, args?: { input?: { principalId: string; state: string } }) => {
				if (command === "info")
					return Promise.resolve({
						bridge: 1,
						version: "0.1.0",
						platform: "ios",
						locked: false,
						device_id: "a".repeat(32),
					});
				if (command === "offline_get") return Promise.resolve(read());
				if (command === "offline_set") {
					const input = args?.input;
					const current = read();
					const same = current.state !== "off" && current.principalId === input?.principalId ? current : null;
					const next =
						input?.state === "on"
							? { state: "on", principalId: input.principalId, key: same?.key ?? newKey() }
							: { state: "off" };
					localStorage.setItem(KEY, JSON.stringify(next));
					return Promise.resolve(next);
				}
				return Promise.reject(new Error("Unknown command"));
			},
		}),
	});
};

/** The admin allows offline mode for the organization, and turns it off again after the test. */
async function allowOffline(admin: BrowserContext, offline: "off" | "app"): Promise<void> {
	await call(admin, "POST", "/api/v1/directory/offline-settings", { offline });
}

/** Turns offline mode on for this device in Settings, and waits until the device has the whole build. */
async function turnOn(page: Page): Promise<void> {
	await page.goto("/settings/account");
	await page.getByRole("button", { name: "Turn on for this device" }).click();
	await expect(page.getByText("Offline mode is on. Saved on this device.")).toBeVisible({ timeout: 30_000 });
}

test.describe.configure({ mode: "serial" });

test.describe("offline mode in the Asterra app", () => {
	let admin: BrowserContext;
	test.beforeAll(async ({ browser }) => {
		admin = await signIn(browser, "tomasz");
		await allowOffline(admin, "app");
	});
	test.afterAll(async () => {
		await allowOffline(admin, "off");
		await admin.close();
	});

	test("with no network, the app opens the workspace with the offline banner and connects again", async ({
		browser,
	}) => {
		const context = await signIn(browser, "nadia");
		try {
			const page = await context.newPage();
			await page.addInitScript(FAKE_BRIDGE);
			await turnOn(page);

			await context.setOffline(true);
			await page.reload();
			await expect(page.getByText(/^You are offline\. Last sync: /)).toBeVisible({ timeout: 20_000 });
			await expect(page.getByRole("heading", { name: "Not available offline" })).toBeVisible();
			await expect(page.getByText("nadia@example.com", { exact: false })).toBeVisible();

			await context.setOffline(false);
			await expect(page.getByText(/^You are offline/)).toBeHidden({ timeout: 40_000 });
			await expect(page.getByRole("navigation", { name: "Products" })).toBeVisible();
		} finally {
			await context.close();
		}
	});

	test("with the network, a start shows the build of the server, not an older saved build", async ({ browser }) => {
		const context = await signIn(browser, "nadia");
		try {
			const page = await context.newPage();
			await page.addInitScript(FAKE_BRIDGE);
			await turnOn(page);
			// A saved build of a different id, newer on the device than the build of the server. Its page has a mark.
			await page.evaluate(async () => {
				const names = (await caches.keys()).filter((name) => name.startsWith("asterra-app:"));
				const saved = await caches.open(names[0] as string);
				const html = await (await saved.match("/"))?.text();
				const manifest = await (await saved.match("/asterra-build.json"))?.json();
				const older = await caches.open("asterra-app:/assets/index-Older.js");
				await older.put(
					"/",
					new Response(html?.replace("<head>", '<head><meta name="asterra-saved-build">'), {
						headers: { "content-type": "text/html" },
					}),
				);
				await older.put("/asterra-build.json", Response.json({ ...manifest, saved_at: Date.now() + 60_000 }));
			});

			await context.setOffline(true);
			await page.reload();
			await expect(page.getByText(/^You are offline/)).toBeVisible({ timeout: 20_000 });
			await expect(page.locator('meta[name="asterra-saved-build"]')).toHaveCount(1);

			await context.setOffline(false);
			await page.reload();
			await expect(page.getByRole("navigation", { name: "Products" })).toBeVisible();
			await expect(page.locator('meta[name="asterra-saved-build"]')).toHaveCount(0);
		} finally {
			await context.close();
		}
	});
});

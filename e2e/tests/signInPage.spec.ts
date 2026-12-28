import { devices, expect, test } from "@playwright/test";
import { BASE_URL } from "../support/server.ts";

// A site that shows a sign-in page without its own name, on each path and with the status 200, looks like a
// phishing kit to a scanner. These tests go through the real assets router, which the workerd tests cannot reach.

test("the sign-in page names the host of the instance", async ({ page }) => {
	const host = new URL(BASE_URL).host;
	await page.goto("/");
	await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
	await expect(page.getByRole("main").getByText(host, { exact: true })).toBeVisible();
	await expect(page).toHaveTitle(`Sign in – ${host} – Asterra`);
});

test("a path without a page gets the status 404 and no sign-in page, and a path of the app gets 200", async ({
	page,
}) => {
	const unknown = await page.goto("/wp-login.php");
	expect(unknown?.status()).toBe(404);
	// The body is the shell. It shows a "not found" page there, and no form for a password.
	await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
	await expect(page.getByLabel("Password")).toHaveCount(0);
	await page.getByRole("link", { name: "Go to Asterra" }).click();
	await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
	const inbox = await page.goto("/mail/inbox");
	expect(inbox?.status()).toBe(200);
	const robots = await page.request.get("/robots.txt");
	expect(robots.headers()["content-type"]).toMatch(/^text\/plain/);
	expect(await robots.text()).toContain("Disallow: /");
});

// iOS zooms in on a text field that has text smaller than 16px. The app loads no page after the sign-in, so the zoom
// stays: each page then goes out of the right edge of the screen.
test("on a phone, each field of the sign-in page has 16px text, and the code of two-step verification too", async ({
	browser,
}) => {
	const { defaultBrowserType: _, ...phone } = devices["iPhone 13"];
	const context = await browser.newContext(phone);
	try {
		const page = await context.newPage();
		// No person of the seed data has two-step verification, so the test answers the password step itself.
		await page.route("**/auth/session", (route) => route.fulfill({ json: { status: "totp_required" } }));
		await page.goto("/");
		const fontSize = (label: string) =>
			page.getByLabel(label, { exact: true }).evaluate((field) => Number.parseFloat(getComputedStyle(field).fontSize));
		expect(await fontSize("Address")).toBeGreaterThanOrEqual(16);
		expect(await fontSize("Password")).toBeGreaterThanOrEqual(16);
		await page.getByLabel("Address", { exact: true }).fill("ingrid@example.com");
		await page.getByLabel("Password", { exact: true }).fill("a password");
		await page.getByRole("button", { name: "Sign in", exact: true }).click();
		await expect(page.getByLabel("Code", { exact: true })).toBeVisible();
		expect(await fontSize("Code")).toBeGreaterThanOrEqual(16);
	} finally {
		await context.close();
	}
});

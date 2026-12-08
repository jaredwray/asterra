import { expect, test } from "@playwright/test";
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

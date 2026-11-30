import { expect, type Page, test } from "@playwright/test";

/** Collects console errors, which include each CSP violation, and uncaught page errors. */
function watchErrors(page: Page): string[] {
	const errors: string[] = [];
	page.on("console", (message) => {
		if (message.type() === "error") errors.push(message.text());
	});
	page.on("pageerror", (error) => errors.push(error.message));
	return errors;
}

test("the home page shows its heading and the first screenshot, with no error", async ({ page }) => {
	const errors = watchErrors(page);
	await page.goto("/");
	await expect(page.getByRole("heading", { level: 1 })).toHaveText(
		"Mail, chat and documents on your own Cloudflare account.",
	);
	const hero = page.getByRole("tabpanel").first().getByRole("img");
	await expect(hero).toBeVisible();
	await expect.poll(() => hero.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
	expect(errors).toEqual([]);
});

test("the arrow keys move between the tabs of the product tour", async ({ page }) => {
	await page.goto("/");
	const tour = page.getByRole("tablist", { name: "Product tour" });
	await tour.getByRole("tab", { name: "Mail" }).focus();
	await page.keyboard.press("ArrowRight");
	const chat = tour.getByRole("tab", { name: "Chat" });
	await expect(chat).toBeFocused();
	await expect(chat).toHaveAttribute("aria-selected", "true");
	const panel = page.locator(`#${await chat.getAttribute("aria-controls")}`);
	await expect(panel.getByRole("img")).toHaveAttribute("alt", /The Design room of Chat/);
});

test("the product tour goes from tab to tab by itself", async ({ page }) => {
	// A fake clock: the test does not wait 6 seconds for each tab.
	await page.clock.install();
	await page.goto("/");
	const tour = page.getByRole("tablist", { name: "Product tour" });
	await expect(page.getByRole("button", { name: "Pause the tour" })).toBeVisible();
	await page.clock.runFor(6_100);
	await expect(tour.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
	// The second step fails if only the first timer starts.
	await page.clock.runFor(6_100);
	await expect(tour.getByRole("tab", { name: "Docs" })).toHaveAttribute("aria-selected", "true");
});

for (const path of ["/docs/self-hosting/", "/changelog/"]) {
	test(`${path} runs its scripts under the hash CSP and links back to the home page`, async ({ page }) => {
		const errors = watchErrors(page);
		const response = await page.goto(path);
		expect(response?.status()).toBe(200);
		expect(response?.headers()["content-security-policy"]).toContain("'sha256-");
		await expect(page.getByRole("link", { name: "Asterra home" })).toHaveAttribute("href", "/");
		// The theme script of docula sets data-theme on <html>. The CSP blocks it if a hash is missing.
		await expect(page.locator("html")).toHaveAttribute("data-theme", /light|dark/);
		expect(errors).toEqual([]);
	});
}

test("the newsletter form sends the address and shows the next step", async ({ page }) => {
	await page.goto("/#newsletter");
	const form = page.locator("#newsletter");
	await form.getByLabel("Email address").fill(`reader-${Date.now()}@example.com`);
	await form.getByRole("button", { name: "Subscribe" }).click();
	await expect(form.getByRole("status")).toHaveText("Look in your inbox. We sent you a link to confirm your address.");
});

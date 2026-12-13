import { expect, test } from "@playwright/test";

// The download page and the download routes in the built Worker. content/downloads.json lists no release yet, so
// the page shows the empty state and each file path is 404. test/build/downloads.test.ts renders a page with
// releases, and test/worker/ runs the routes against a real local R2.

test("the download page says that there is no release yet, and the header links to it", async ({ page }) => {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	await page.goto("/");
	await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Download" }).click();
	await expect(page).toHaveURL(/\/download$/);
	await expect(page.getByRole("heading", { level: 1 })).toHaveText("The Asterra app");
	await expect(page.getByRole("heading", { name: "No release yet" })).toBeVisible();
	await expect(page.getByRole("link", { name: "source on GitHub" })).toHaveAttribute("href", /apps\/client$/);
	expect(errors).toEqual([]);
});

test("the download routes run before the Next app", async ({ request }) => {
	const update = await request.get("/download/update/stable/linux/x86_64/deb/0.1.0?b=0");
	expect(update.status()).toBe(204);
	expect(update.headers()["cache-control"]).toBe("no-store");
	const malformed = await request.get("/download/update/stable/linux/x86_64/deb/latest?b=0");
	expect(malformed.status()).toBe(400);
	const file = await request.get("/download/0.1.0/SHA256SUMS");
	expect(file.status()).toBe(404);
	expect(file.headers()["content-security-policy"]).toContain("default-src 'none'");
});

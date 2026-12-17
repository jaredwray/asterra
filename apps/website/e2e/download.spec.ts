import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { latestRelease, parseManifest } from "../src/download/manifest.ts";

// The download page and the download routes in the built Worker. The page must show what content/downloads.json
// lists, so the test reads that file: each PR that offers a build changes it. The local R2 bucket of the run is
// empty, so each file path is 404. test/build/downloads.test.ts renders pages with releases, and test/worker/
// runs the routes against a real local R2.

const manifest = parseManifest(JSON.parse(readFileSync(new URL("../content/downloads.json", import.meta.url), "utf8")));

test("the download page shows the build that the manifest lists, and the header links to it", async ({ page }) => {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	await page.goto("/");
	await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Download" }).click();
	await expect(page).toHaveURL(/\/download$/);
	await expect(page.getByRole("heading", { level: 1 })).toHaveText("The Asterra app");
	const stable = latestRelease(manifest, "stable");
	const shown = stable ?? latestRelease(manifest, "preview");
	if (shown) {
		const title = `${stable ? "Asterra" : "Asterra preview"} ${shown.version}`;
		await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
		await expect(page.getByRole("link", { name: "SHA256SUMS" }).first()).toHaveAttribute(
			"href",
			`/download/${shown.version}/SHA256SUMS`,
		);
	} else {
		await expect(page.getByRole("heading", { name: "No release yet" })).toBeVisible();
		await expect(page.getByRole("link", { name: "source on GitHub" })).toHaveAttribute("href", /apps\/client$/);
	}
	expect(errors).toEqual([]);
});

test("the download routes run before the Next app", async ({ request }) => {
	// No release is higher than this version, so the answer is "no update" for each manifest.
	const update = await request.get("/download/update/stable/linux/x86_64/deb/999.0.0?b=0");
	expect(update.status()).toBe(204);
	expect(update.headers()["cache-control"]).toBe("no-store");
	const malformed = await request.get("/download/update/stable/linux/x86_64/deb/latest?b=0");
	expect(malformed.status()).toBe(400);
	const file = await request.get("/download/0.1.0/SHA256SUMS");
	expect(file.status()).toBe(404);
	expect(file.headers()["content-security-policy"]).toContain("default-src 'none'");
});

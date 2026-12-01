import { expect, type Page, test } from "@playwright/test";
import { signIn, unique } from "../support/chat.ts";
import { BASE_URL } from "../support/server.ts";

const JSON_HEADERS = { origin: BASE_URL, "content-type": "application/json" };

/** Clicks the Labels heading, and waits until the server saved the choice. */
async function toggleLabels(page: Page): Promise<void> {
	const saved = page.waitForResponse(
		(response) => response.url().endsWith("/api/v1/mail/settings") && response.request().method() === "POST",
	);
	await page.getByRole("button", { name: "Labels", exact: true }).click();
	expect((await saved).ok()).toBe(true);
}

// The labels in the sidebar of Mail collapse: a row with nested labels, and all the labels with the heading.
// The Labels section is closed until the person opens it. The server keeps that choice, so it stays after a
// reload and in a different browser. The browser keeps the collapsed rows, so a reload shows them collapsed.
test("the labels are closed until a person opens them, and the choice and the collapsed rows stay", async ({
	browser,
}) => {
	const person = await signIn(browser, "meiling");
	let other: Awaited<ReturnType<typeof signIn>> | null = null;
	const reset = () =>
		person.request.post("/api/v1/mail/settings", {
			headers: JSON_HEADERS,
			data: { sidebar: { labels_expanded: false } },
		});
	try {
		// A retry of this test starts with the default too.
		expect((await reset()).ok()).toBe(true);
		const parent = unique("Projects");
		for (const name of [parent, `${parent}/Alpha`]) {
			const created = await person.request.post("/api/v1/mail/labels", { headers: JSON_HEADERS, data: { name } });
			expect(created.ok(), await created.text()).toBe(true);
		}

		const page = await person.newPage();
		await page.goto("/mail/inbox");
		const parentLink = page.getByRole("link", { name: parent, exact: true });
		const child = page.getByRole("link", { name: `${parent}/Alpha` });
		const toggle = page.getByRole("button", { name: `Nested labels of ${parent}` });
		const heading = page.getByRole("button", { name: "Labels", exact: true });
		await expect(heading).toHaveAttribute("aria-expanded", "false");
		await expect(parentLink).toBeHidden();

		await toggleLabels(page);
		await expect(heading).toHaveAttribute("aria-expanded", "true");
		await expect(child).toBeVisible();
		await expect(toggle).toHaveAttribute("aria-expanded", "true");

		await toggle.click();
		await expect(child).toHaveCount(0);
		await expect(toggle).toHaveAttribute("aria-expanded", "false");
		await page.reload();
		await expect(parentLink).toBeVisible();
		await expect(child).toHaveCount(0);

		await toggleLabels(page);
		await expect(heading).toHaveAttribute("aria-expanded", "false");
		await expect(parentLink).toBeHidden();
		await page.reload();
		await expect(parentLink).toBeHidden();

		await toggleLabels(page);
		await expect(parentLink).toBeVisible();
		await expect(child).toHaveCount(0);

		// A different browser gets the open Labels section from the server. The collapsed rows stay in the first browser.
		other = await signIn(browser, "meiling");
		const otherPage = await other.newPage();
		await otherPage.goto("/mail/inbox");
		await expect(otherPage.getByRole("button", { name: "Labels", exact: true })).toHaveAttribute(
			"aria-expanded",
			"true",
		);
		await expect(otherPage.getByRole("link", { name: `${parent}/Alpha` })).toBeVisible();

		await toggle.click();
		await expect(child).toBeVisible();
	} finally {
		await reset();
		await other?.close();
		await person.close();
	}
});

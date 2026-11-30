import { expect, test } from "@playwright/test";
import { signIn, unique } from "../support/chat.ts";
import { BASE_URL } from "../support/server.ts";

const JSON_HEADERS = { origin: BASE_URL, "content-type": "application/json" };

// The labels in the sidebar of Mail collapse: a row with nested labels, and all the labels with the heading.
// The browser keeps the collapsed rows, so a reload shows them collapsed.
test("a person collapses a label with nested labels and all the labels, and a reload keeps them", async ({
	browser,
}) => {
	const person = await signIn(browser, "meiling");
	try {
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
		await expect(child).toBeVisible();
		await expect(toggle).toHaveAttribute("aria-expanded", "true");

		await toggle.click();
		await expect(child).toHaveCount(0);
		await expect(toggle).toHaveAttribute("aria-expanded", "false");
		await page.reload();
		await expect(parentLink).toBeVisible();
		await expect(child).toHaveCount(0);

		await heading.click();
		await expect(heading).toHaveAttribute("aria-expanded", "false");
		await expect(parentLink).toBeHidden();
		await page.reload();
		await expect(parentLink).toBeHidden();

		await heading.click();
		await expect(parentLink).toBeVisible();
		await expect(child).toHaveCount(0);
		await toggle.click();
		await expect(child).toBeVisible();
	} finally {
		await person.close();
	}
});

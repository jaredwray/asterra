import { expect, test } from "@playwright/test";
import { signIn } from "../support/chat.ts";

// Admin › Webhooks: an admin opens the delivery log with its two filters and its settings, and starts and stops a
// capture. The local Worker has no receiver, so the test does not check rows: other tests can send a POST that
// fails. A member has no Webhooks section.
test("an admin opens the webhook delivery log, and a member cannot", async ({ browser }) => {
	const admin = await signIn(browser, "tomasz");
	const member = await signIn(browser, "chidi");
	try {
		const page = await admin.newPage();
		await page.goto("/admin");
		await page.getByRole("link", { name: "Webhooks", exact: true }).click();
		await expect(page).toHaveURL(/\/admin\/webhooks$/);
		await expect(page.getByRole("heading", { name: "Webhooks", level: 1 })).toBeVisible();
		await expect(page.getByRole("heading", { name: "Deliveries" })).toBeVisible();
		await expect(page.getByLabel("User")).toBeVisible();
		await expect(page.getByLabel("Endpoint")).toBeVisible();
		await expect(page.getByText("The deliveries did not load.")).toHaveCount(0);
		await expect(page.getByLabel("Keep the log for")).toBeVisible();

		await page.getByLabel("Duration").click();
		await page.getByRole("option", { name: "15 minutes" }).click();
		await page.getByRole("button", { name: "Start capture" }).click();
		await expect(page.getByRole("button", { name: "Stop capture" })).toBeFocused();
		await expect(page.getByText("The list refreshes each 5 seconds while the capture runs.")).toBeVisible();
		await page.getByRole("button", { name: "Stop capture" }).click();
		await expect(page.getByRole("button", { name: "Start capture" })).toBeFocused();

		const other = await member.newPage();
		await other.goto("/admin/webhooks");
		await expect(other.getByText("Only owners and admins can use this section.")).toBeVisible();
		await expect(other.getByRole("link", { name: "Webhooks", exact: true })).toHaveCount(0);
	} finally {
		await admin.close();
		await member.close();
	}
});

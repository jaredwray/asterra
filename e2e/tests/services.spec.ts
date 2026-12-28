import { expect, type Page, test } from "@playwright/test";
import { signIn } from "../support/chat.ts";

type Service = "mail" | "calendar" | "chat" | "meet" | "drive";

// The core services in Admin › General. The setting is for the organization, and each test of the run uses the same
// Worker, so these tests do not save a change on the server. The browser gets the list of an organization with some
// services off. `apps/dock/test/service-settings.test.ts` tests the server.

/** Gives the page the answer of `account.whoami` with only these services on. */
async function onlyServices(page: Page, services: () => readonly Service[]): Promise<void> {
	await page.route("**/api/v1/account", async (route) => {
		if (route.request().method() !== "GET") return route.fallback();
		const response = await route.fetch();
		await route.fulfill({ response, json: { ...(await response.json()), services: services() } });
	});
}

test("a service that is off is not in the rail, and its pages say so", async ({ browser }) => {
	const context = await signIn(browser, "meiling");
	try {
		const page = await context.newPage();
		await onlyServices(page, () => ["calendar", "drive"]);
		await page.goto("/");
		// Mail is off, so the first page is the page of the first service that is on.
		await expect(page).toHaveURL(/\/calendar$/);
		const rail = page.getByRole("navigation", { name: "Products" });
		await expect(rail.getByRole("link", { name: "Drive" })).toBeVisible();
		for (const name of ["Mail", "Chat", "Meet"]) await expect(rail.getByRole("link", { name })).toHaveCount(0);

		// An old link to a page of Mail.
		await page.goto("/mail/inbox");
		await expect(page.getByRole("heading", { name: "Mail is turned off" })).toBeVisible();
		await page.getByRole("link", { name: "Go to the first page", exact: true }).click();
		await expect(page).toHaveURL(/\/calendar$/);
	} finally {
		await context.close();
	}
});

test("an admin turns a service off, and the rail follows with no reload", async ({ browser }) => {
	const context = await signIn(browser, "nadia");
	try {
		const page = await context.newPage();
		let on: readonly Service[] = ["mail", "calendar", "chat", "meet", "drive"];
		let sent: unknown = null;
		await onlyServices(page, () => on);
		await page.route("**/api/v1/directory/service-settings", async (route) => {
			if (route.request().method() !== "POST") return route.fallback();
			sent = route.request().postDataJSON();
			on = on.filter((service) => service !== "meet");
			await route.fulfill({ json: { mail: true, calendar: true, chat: true, meet: false, drive: true } });
		});
		await page.goto("/admin/general");
		const rail = page.getByRole("navigation", { name: "Products" });
		await expect(rail.getByRole("link", { name: "Meet" })).toBeVisible();
		const save = page.getByRole("button", { name: "Save the services" });
		await expect(save).toBeDisabled();
		await page.getByRole("checkbox", { name: /^Meet/ }).uncheck();
		await save.click();
		await expect(page.getByText("Off now: Meet.")).toBeVisible();
		await expect(rail.getByRole("link", { name: "Meet" })).toHaveCount(0);
		// Only the changed service, so a change of a different admin stays.
		expect(sent).toEqual({ meet: false });
	} finally {
		await context.close();
	}
});

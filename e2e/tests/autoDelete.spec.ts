import { type BrowserContext, expect, test } from "@playwright/test";
import { signIn, unique } from "../support/chat.ts";
import { BASE_URL } from "../support/server.ts";

const JSON_HEADERS = { origin: BASE_URL, "content-type": "application/json" };

async function post<T>(context: BrowserContext, path: string, data: unknown): Promise<T> {
	const response = await context.request.post(path, { headers: JSON_HEADERS, data });
	expect(response.ok(), `POST ${path}: ${response.status()} ${await response.text()}`).toBe(true);
	return (await response.json()) as T;
}

// Auto delete in Admin › Mail and in the settings of a shared mailbox. The default of the organization stays off,
// because it erases mail in the mailboxes of the tests that run at the same time.
test("an admin lets the mailboxes choose auto delete, and a member sets the days of a shared mailbox", async ({
	browser,
}) => {
	const admin = await signIn(browser, "tomasz");
	const member = await signIn(browser, "rafael");
	const local = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const name = unique("Billing");
	try {
		const me = await (await member.request.get("/api/v1/account")).json();
		const { team_mailbox: mailbox } = await post<{ team_mailbox: { id: string } }>(
			admin,
			"/api/v1/directory/team-mailboxes",
			{ display_name: name, address: `billing-${local}@example.com`, member_ids: [me.principal.id] },
		);
		const page = await member.newPage();
		const section = page.getByRole("region", { name: "Auto delete" });

		// At first, the organization sets auto delete for each mailbox, and the member can only read it.
		await page.goto(`/mail/team/${mailbox.id}/settings`);
		await expect(section.getByText("Auto delete is off in this mailbox.")).toBeVisible();
		await expect(section.getByText("Your organization sets this for each mailbox.")).toBeVisible();
		await expect(section.getByRole("combobox")).toHaveCount(0);

		const adminPage = await admin.newPage();
		await adminPage.goto("/admin/mail");
		const card = adminPage.getByRole("form", { name: "Auto delete" });
		const save = card.getByRole("button", { name: "Save auto delete" });
		const enabled = card.getByRole("checkbox", { name: /Erase old mail in Trash and Spam/ });
		await expect(save).toBeDisabled();
		// The card tells what a save erases before the admin saves it. This test does not save it.
		await enabled.check();
		await expect(card.getByRole("spinbutton", { name: "Days that mail stays" })).toHaveValue("30");
		await expect(card.getByRole("status")).toContainText("for 30 days or more. Nobody can restore it.");
		await enabled.uncheck();
		await expect(save).toBeDisabled();
		await card.getByRole("checkbox", { name: /Let each mailbox choose/ }).check();
		await save.click();
		await expect(adminPage.getByText("The auto delete setting is saved.")).toBeVisible();

		await page.reload();
		await section.getByRole("combobox", { name: "Auto delete" }).click();
		await page.getByRole("option", { name: "Erase after a number of days" }).click();
		await section.getByRole("spinbutton", { name: "Days that mail stays" }).fill("14");
		await expect(section.getByRole("status")).toContainText("for 14 days or more. Nobody can restore it.");
		await section.getByRole("button", { name: "Save auto delete" }).click();
		await expect(page.getByText("Asterra erases mail that stayed in Trash or Spam for 14 days.")).toBeVisible();

		// Trash and Spam tell the days to each reader of the mailbox. The inbox does not.
		const notice = page.getByRole("main").getByText("Asterra erases mail that stayed in Trash or Spam for 14 days.");
		await page.goto(`/mail/team/${mailbox.id}/trash`);
		await expect(notice).toBeVisible();
		await page.goto(`/mail/team/${mailbox.id}/spam`);
		await expect(notice).toBeVisible();
		await page.goto(`/mail/team/${mailbox.id}/inbox`);
		await expect(page.getByRole("link", { name: "Mailbox settings" })).toBeVisible();
		await expect(notice).toHaveCount(0);

		// The admin takes the choice back. The setting of the organization then applies again.
		await card.getByRole("checkbox", { name: /Let each mailbox choose/ }).uncheck();
		await expect(card.getByRole("status")).toContainText("the choices of the mailboxes do not count");
		await save.click();
		await expect(save).toBeDisabled();
		await page.goto(`/mail/team/${mailbox.id}/settings`);
		await expect(section.getByText("Auto delete is off in this mailbox.")).toBeVisible();
	} finally {
		await admin.request.post("/api/v1/mail/org-settings", {
			headers: JSON_HEADERS,
			data: { auto_delete: { enabled: false, days: 30, allow_override: false } },
		});
		await admin.close();
		await member.close();
	}
});

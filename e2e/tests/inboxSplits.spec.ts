import { type BrowserContext, expect, test } from "@playwright/test";
import { signIn, unique } from "../support/chat.ts";
import { BASE_URL } from "../support/server.ts";

const JSON_HEADERS = { origin: BASE_URL, "content-type": "application/json" };

async function post<T>(context: BrowserContext, path: string, data: unknown): Promise<T> {
	const response = await context.request.post(path, { headers: JSON_HEADERS, data });
	expect(response.ok(), `POST ${path}: ${response.status()} ${await response.text()}`).toBe(true);
	return (await response.json()) as T;
}

// The split inbox with no AI call: a member adds the split Important in the settings of a new shared mailbox.
// The inbox shows the tabs Important and Other. A member marks a conversation as important, and it moves to the
// Important tab. The ` key moves between the tabs.
test("a member marks a conversation as important, and it moves to the Important tab", async ({ browser }) => {
	const admin = await signIn(browser, "tomasz");
	const member = await signIn(browser, "rafael");
	const local = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const address = `splits-${local}@example.com`;
	try {
		const me = await (await member.request.get("/api/v1/account")).json();
		const { team_mailbox: mailbox } = await post<{ team_mailbox: { id: string } }>(
			admin,
			"/api/v1/directory/team-mailboxes",
			{ display_name: unique("Splits"), address, member_ids: [me.principal.id] },
		);
		const urgent = unique("Server down");
		const plain = unique("Lunch");
		for (const subject of [urgent, plain]) {
			await post(admin, "/api/v1/mail/messages", { to: [address], subject, text: "Hello." });
		}

		const page = await member.newPage();
		await page.goto(`/mail/team/${mailbox.id}/settings`);
		const panel = page.getByRole("region", { name: "Inbox splits" });
		await expect(panel.getByText("The inbox has no split.")).toBeVisible();
		await panel.getByRole("combobox", { name: "Add a split" }).click();
		await page.getByRole("option", { name: "Important" }).click();
		await expect(panel.getByText("1. Important")).toBeVisible();

		await page.goto(`/mail/team/${mailbox.id}/inbox`);
		const tabs = page.getByRole("tablist", { name: "Inbox splits" });
		const importantTab = tabs.getByRole("tab", { name: /^Important/ });
		const otherTab = tabs.getByRole("tab", { name: /^Other/ });
		await expect(importantTab).toHaveAttribute("aria-selected", "true");
		await expect(page.getByRole("listitem").filter({ hasText: plain })).toHaveCount(0);

		await otherTab.click();
		const row = page.getByRole("listitem").filter({ hasText: urgent });
		await expect(row).toBeVisible();
		await expect(page.getByRole("listitem").filter({ hasText: plain })).toBeVisible();
		await row.getByRole("checkbox").check();
		await page.getByRole("button", { name: "Important", exact: true }).click();
		await expect(importantTab).toContainText("1");

		await page.keyboard.press("`");
		await expect(importantTab).toHaveAttribute("aria-selected", "true");
		await expect(page.getByRole("listitem").filter({ hasText: urgent })).toBeVisible();
		await expect(page.getByRole("listitem").filter({ hasText: plain })).toHaveCount(0);
	} finally {
		await admin.close();
		await member.close();
	}
});

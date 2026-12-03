import { expect, test } from "@playwright/test";
import { createAgent, deleteAgents } from "../support/agents.ts";
import { createRoom, post, signIn, unique } from "../support/chat.ts";
import { BASE_URL } from "../support/server.ts";

// Notifications is one feed of each product. A sponsor opens it from the rail, sees the mail that an agent wants
// to send and a mention in Chat in one list, and approves the mail there. The unread count of the rail falls.
test("a sponsor opens Notifications from the rail, sees a mail approval and a chat mention, and approves the mail", async ({
	browser,
	request,
}) => {
	// Tomasz is an admin. He creates the agent for Ingrid, so Ingrid is its sponsor and decides its held mail.
	const admin = await signIn(browser, "tomasz");
	const sponsor = await signIn(browser, "ingrid");
	const nadia = await signIn(browser, "nadia");
	const agentName = unique("Courier");
	const subject = unique("Quote");
	const mention = unique("Check the plan");
	const ids: string[] = [];
	try {
		const account = await sponsor.request.get("/api/v1/account", { headers: { origin: BASE_URL } });
		expect(account.ok(), await account.text()).toBe(true);
		const { principal } = (await account.json()) as { principal: { id: string } };
		const agent = await createAgent(admin, request, agentName, principal.id);
		ids.push(agent.id);

		const room = await createRoom(nadia, unique("Site visit"), [sponsor]);
		await post(nadia, room, `@ingrid ${mention}`);
		const held = await agent.post("/api/v1/mail/messages", {
			to: ["buyer@partner.example"],
			subject,
			text: "The numbers are ready.",
		});
		expect(held.ok(), await held.text()).toBe(true);
		expect(((await held.json()) as { status: string }).status).toBe("pending_approval");

		// The rail shows the unread count on each page. The sponsor opens Notifications from it.
		const page = await sponsor.newPage();
		await page.goto("/mail/inbox");
		const rail = page.getByRole("navigation", { name: "Products" });
		const link = rail.getByRole("link", { name: /^Notifications/ });
		const badge = link.locator(".rail-badge [aria-hidden]");
		await expect(badge).toBeVisible();
		await link.click();
		await expect(page).toHaveURL(/\/notifications$/);
		await expect(page.getByRole("heading", { name: "Notifications" })).toBeVisible();
		await expect(link).toHaveAttribute("aria-current", "page");

		const list = page.getByRole("list", { name: "All notifications" });
		const mentionItem = list.getByRole("listitem").filter({ hasText: mention });
		await expect(mentionItem).toContainText("Nadia Rahman mentioned you");
		await expect(mentionItem).toContainText("Chat");
		const approval = list.getByRole("listitem").filter({ hasText: subject });
		await expect(approval).toContainText(agentName);
		await expect(approval).toContainText("asks for your approval to send mail");
		await expect(approval).toContainText("To buyer@partner.example.");

		// The filter of decisions shows the mail and not the mention.
		await page.getByRole("link", { name: /^Needs your decision/ }).click();
		await expect(page).toHaveURL(/\/notifications\/decisions$/);
		const decisions = page.getByRole("list", { name: "Needs your decision notifications" });
		await expect(decisions.getByRole("listitem").filter({ hasText: subject })).toHaveCount(1);
		await expect(decisions.getByRole("listitem").filter({ hasText: mention })).toHaveCount(0);

		// One click sends the mail. The item goes away, and the unread count of the rail falls by one.
		const before = Number(await badge.textContent());
		await decisions
			.getByRole("listitem")
			.filter({ hasText: subject })
			.getByRole("button", { name: `Approve the mail “${subject}” of ${agentName}` })
			.click();
		await expect(page.getByText(`The mail of ${agentName} is sent.`, { exact: true })).toBeVisible();
		await expect(decisions.getByRole("listitem").filter({ hasText: subject })).toHaveCount(0);
		if (before > 1) await expect(badge).toHaveText(String(before - 1));
		else await expect(badge).toHaveCount(0);

		// The old Activity path of Chat opens the Chat filter, with the mention.
		await page.goto("/chat/activity");
		await expect(page).toHaveURL(/\/notifications\/chat$/);
		await expect(page.getByRole("list", { name: "Chat notifications" })).toContainText(mention);
	} finally {
		await deleteAgents(admin, ids);
		await admin.close();
		await sponsor.close();
		await nadia.close();
	}
});

test("Notifications has a phone layout: the rail opens from the menu, and the filters scroll", async ({ browser }) => {
	const person = await signIn(browser, "ingrid", { viewport: { width: 390, height: 844 }, hasTouch: true });
	try {
		const page = await person.newPage();
		await page.goto("/notifications");
		await expect(page.getByRole("heading", { name: "Notifications" })).toBeVisible();
		// At 900px and below, the rail is in the drawer of the menu button.
		await page.getByRole("button", { name: "Main menu" }).click();
		await expect(
			page.getByRole("navigation", { name: "Products" }).getByRole("link", { name: /^Notifications/ }),
		).toBeVisible();
		await page.keyboard.press("Escape");
		// The page does not scroll sideways: the filters scroll in their own row.
		const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
		expect(overflow).toBeLessThanOrEqual(0);
		await expect(page.getByRole("navigation", { name: "Notification filters" })).toBeVisible();
	} finally {
		await person.close();
	}
});

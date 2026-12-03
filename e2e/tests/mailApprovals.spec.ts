import { expect, test } from "@playwright/test";
import { type Agent, createAgent, deleteAgents } from "../support/agents.ts";
import { signIn, unique } from "../support/chat.ts";

interface Held {
	status: string;
	draft_id: string;
	blocked_recipients: string[];
}

interface Draft {
	status: string;
	reason: string | null;
	message_id: string | null;
	edited: boolean;
}

/** Sends mail as the agent to an address that its outbound policy does not allow. Returns the pending draft. */
async function hold(agent: Agent, to: string, subject: string): Promise<Held> {
	const response = await agent.post("/api/v1/mail/messages", { to: [to], subject, text: "The numbers are ready." });
	expect(response.ok(), `the send of ${subject}: ${response.status()} ${await response.text()}`).toBe(true);
	const held = (await response.json()) as Held;
	expect(held.status).toBe("pending_approval");
	expect(held.blocked_recipients).toEqual([to]);
	return held;
}

/** The pending draft, as the agent reads it. */
async function draftOf(agent: Agent, id: string): Promise<Draft> {
	const response = await agent.get(`/api/v1/mail/pending-drafts/${id}`);
	expect(response.ok(), `the draft ${id}: ${response.status()} ${await response.text()}`).toBe(true);
	return (await response.json()) as Draft;
}

// The outbound policy of a new agent allows only internal mail. A send to an external address waits for the
// sponsor of the agent. The sponsor decides with one click in Notifications, or opens the review
// in Mail, changes the mail and sends it, or rejects it with a reason.
test("a sponsor approves the mail of an agent in Notifications, and changes and rejects mail in the approvals view of Mail", async ({
	browser,
	request,
}) => {
	// Tomasz is an admin. He creates the agent, so he is its sponsor.
	const admin = await signIn(browser, "tomasz");
	const agentName = unique("Courier");
	const external = `${unique("buyer")
		.toLowerCase()
		.replace(/[^a-z0-9]/g, "")}@partner.example`;
	const first = unique("Offer");
	const second = unique("Invoice");
	const third = unique("Reminder");
	const ids: string[] = [];
	try {
		const agent = await createAgent(admin, request, agentName);
		ids.push(agent.id);

		// The send has a success result. Nothing goes out: the mail waits.
		const one = await hold(agent, external, first);

		// The Notifications of the sponsor show the mail, with its recipient. One click sends it.
		const page = await admin.newPage();
		await page.goto("/notifications/mail");
		const item = page.locator(".notifications-card").filter({ hasText: first });
		await expect(item).toContainText(agentName);
		await expect(item).toContainText(`To ${external}.`);
		await expect(item).toContainText(`does not allow mail to ${external}`);
		await item.getByRole("button", { name: `Approve the mail “${first}” of ${agentName}` }).click();
		await expect(page.getByText(`The mail of ${agentName} is sent.`, { exact: true })).toBeVisible();
		await expect(item).toHaveCount(0);

		// The agent reads the result: the draft has the id of the sent message, and the message names the person.
		const approved = await draftOf(agent, one.draft_id);
		expect(approved).toMatchObject({ status: "approved", edited: false });
		const sent = await agent.get(`/api/v1/mail/messages/${approved.message_id}`);
		expect(sent.ok(), await sent.text()).toBe(true);
		const message = (await sent.json()) as {
			approved_by: { display_name: string } | null;
			approval_action: string | null;
		};
		expect(message.approval_action).toBe("approve");
		expect(message.approved_by?.display_name).toContain("Tomasz");

		// Two more pending drafts. The link of a notification opens the review of the mail in Mail.
		const two = await hold(agent, external, second);
		const three = await hold(agent, external, third);
		await page.reload();
		await page
			.locator(".notifications-card")
			.filter({ hasText: second })
			.getByRole("link", { name: "Review and edit" })
			.click();
		await expect(page).toHaveURL(new RegExp(`/mail/approvals/${two.draft_id}$`));
		const mail = page.getByRole("region", { name: "The mail of the agent" });
		await expect(mail.getByRole("heading", { name: second })).toBeVisible();
		await expect(mail).toContainText(`does not allow mail to ${external}`);

		// The person changes the subject and sends the mail. The list then shows only the third draft.
		await page.getByRole("button", { name: "Edit", exact: true }).click();
		await page.getByLabel("Subject").fill(`${second} (checked)`);
		await page.getByRole("button", { name: "Send with the changes" }).click();
		await expect(page.getByText(`The mail of ${agentName} is sent.`, { exact: true })).toBeVisible();
		await expect(page).toHaveURL(/\/mail\/approvals$/);
		expect(await draftOf(agent, two.draft_id)).toMatchObject({ status: "approved", edited: true });
		const waiting = page.getByRole("region", { name: "Mail that waits for your approval" });
		await expect(waiting).toContainText(third);
		await expect(waiting).not.toContainText(second);

		// The person rejects the third draft with a reason. The agent reads the reason.
		await waiting.getByRole("link", { name: "Review and edit" }).click();
		await page.getByLabel("Reason for the agent (optional)").fill("Send this from the sales mailbox.");
		await page.getByRole("button", { name: "Reject", exact: true }).click();
		await expect(
			page.getByText(`The mail of ${agentName} is rejected. Nothing was sent.`, { exact: true }),
		).toBeVisible();
		expect(await draftOf(agent, three.draft_id)).toMatchObject({
			status: "rejected",
			reason: "Send this from the sales mailbox.",
			message_id: null,
		});
	} finally {
		await deleteAgents(admin, ids);
		await admin.close();
	}
});

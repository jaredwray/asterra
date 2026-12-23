import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { signIn, unique } from "../support/chat.ts";
import { BASE_URL } from "../support/server.ts";

const JSON_HEADERS = { origin: BASE_URL, "content-type": "application/json" };

/** Calls a POST operation with the session of the context, and returns its result. */
async function post<T>(context: BrowserContext, path: string, data: unknown): Promise<T> {
	const response = await context.request.post(path, { headers: JSON_HEADERS, data });
	expect(response.ok(), `POST ${path}: ${response.status()} ${await response.text()}`).toBe(true);
	return (await response.json()) as T;
}

/** Selects a person or an agent in **Add a member** of the open card. */
async function selectCandidate(page: Page, card: ReturnType<Page["locator"]>, name: string): Promise<void> {
	await card.getByRole("combobox", { name: "Add a member" }).click();
	await page.getByRole("option", { name: new RegExp(`^${name}`) }).click();
}

// An owner or an admin decides what each member can do in a shared mailbox, in the settings of the mailbox.
// The rule is the same for a person and an agent: the membership alone decides, and nothing changes on the
// account of the agent. The mail views of a person show only what the person can do.
test("an admin sets what a person and an agent can do in a shared mailbox, and the mail views of the person follow", async ({
	browser,
}) => {
	const admin = await signIn(browser, "tomasz");
	const nadia = await signIn(browser, "nadia");
	const local = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const name = unique("Orders");
	const agentName = unique("Sorter");
	let agentId: string | null = null;
	try {
		// A new agent is a member of no shared mailbox.
		const { principal: agent } = await post<{ principal: { id: string } }>(admin, "/api/v1/directory/principals", {
			kind: "agent",
			display_name: agentName,
			address: `sorter-${local}@example.com`,
		});
		const scopesBefore = (
			(await (await admin.request.get(`/api/v1/directory/agents/${agent.id}/access`)).json()) as { scopes: string[] }
		).scopes;
		agentId = agent.id;
		const { team_mailbox: mailbox } = await post<{ team_mailbox: { id: string } }>(
			admin,
			"/api/v1/directory/team-mailboxes",
			{ display_name: name, address: `orders-${local}@example.com` },
		);

		const page = await admin.newPage();
		await page.goto("/admin/shared-mailboxes");
		const card = page.locator("details.admin-card").filter({ hasText: name });
		await card.locator("summary").click();
		const fresh = card.getByRole("group", { name: "The new member can" });
		for (const scope of ["Read", "Change", "Send"]) await expect(fresh.getByLabel(scope)).toBeChecked();

		// The admin adds Nadia, who can read and change the mailbox, but cannot send from it.
		await selectCandidate(page, card, "Nadia");
		await fresh.getByLabel("Send").uncheck();
		await card.getByRole("button", { name: "Add member" }).click();
		await expect(page.getByText(`can now read and change in ${name}.`)).toBeVisible();
		const nadiaCan = card.getByRole("group", { name: new RegExp(`^What Nadia .* can do in ${name}$`) });
		await expect(nadiaCan.getByLabel("Read")).toBeChecked();
		await expect(nadiaCan.getByLabel("Change")).toBeChecked();
		await expect(nadiaCan.getByLabel("Send")).not.toBeChecked();
		// The form goes back to each scope for the next member.
		await expect(fresh.getByLabel("Send")).toBeChecked();

		// The admin adds the agent with each scope. Nothing changes on the account of the agent.
		await selectCandidate(page, card, agentName);
		await card.getByRole("button", { name: "Add member" }).click();
		await expect(page.getByText(`${agentName} can now read, change and send in ${name}.`)).toBeVisible();
		await expect(page.getByText("now also holds", { exact: false })).toHaveCount(0);
		const access = await admin.request.get(`/api/v1/directory/agents/${agent.id}/access`);
		expect(await access.json()).toMatchObject({
			scopes: scopesBefore,
			team_mailboxes: [{ id: mailbox.id, scopes: ["mail.read", "mail.modify", "mail.send"] }],
		});

		// The card also has the approval rule of each member who can send. Nadia cannot send, so only the agent
		// has a row. The admin makes the mail of the agent wait for an approval.
		const approvals = card.getByRole("region", { name: `Mail approvals of ${name}` });
		await expect(approvals.getByLabel("Needs approval to send")).toHaveCount(1);
		await approvals.getByLabel("Needs approval to send").click();
		await expect(page.getByText(`The mail of ${agentName} from ${name} now waits for an approval.`)).toBeVisible();
		await expect(approvals.getByLabel("Needs approval to send")).toBeChecked();
		const listed = (await (await admin.request.get("/api/v1/directory/team-mailboxes")).json()) as {
			team_mailboxes: { id: string; members: { principal_id: string; requires_approval: boolean }[] }[];
		};
		expect(
			listed.team_mailboxes.find((item) => item.id === mailbox.id)?.members.find((m) => m.principal_id === agent.id),
		).toMatchObject({ requires_approval: true });

		// Nadia sees the mailbox with no Compose button, and a notice says why.
		const mail = await nadia.newPage();
		await mail.goto(`/mail/team/${mailbox.id}/inbox`);
		await expect(mail.getByText("You can read and change this shared mailbox. You cannot send from it.")).toBeVisible();
		await expect(mail.getByRole("button", { name: "Compose" })).toHaveCount(0);
		await expect(mail.getByRole("button", { name: "New label" })).toBeVisible();

		// The admin clears Change. The last check box of a member is off: Remove takes the access away.
		// A click, not `uncheck`: the check box shows the saved scopes, so it changes after the answer of the server.
		await nadiaCan.getByLabel("Change").click();
		await expect(page.getByText(`can now read in ${name}.`)).toBeVisible();
		await expect(nadiaCan.getByLabel("Change")).not.toBeChecked();
		await expect(nadiaCan.getByLabel("Read")).toBeDisabled();
		await mail.reload();
		await expect(mail.getByText("You cannot change it or send from it", { exact: false })).toBeVisible();
		await expect(mail.getByRole("button", { name: "New label" })).toHaveCount(0);
		// The server refuses the send too, not only the page.
		const refused = await nadia.request.post("/api/v1/mail/messages", {
			headers: JSON_HEADERS,
			data: { mailbox_id: mailbox.id, to: ["tomasz@example.com"], text: "Hi" },
		});
		expect(refused.status()).toBe(403);
	} finally {
		if (agentId) {
			await admin.request.delete(`/api/v1/directory/principals/${agentId}`, { headers: { origin: BASE_URL } });
		}
		await admin.close();
		await nadia.close();
	}
});

// An owner or an admin creates a shared mailbox in a dialog. The address is a mailbox name and a saved domain,
// which the admin selects from a list, as in the New member form.
test("an admin creates a shared mailbox on a saved domain from the list", async ({ browser }) => {
	const admin = await signIn(browser, "tomasz");
	const local = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const name = unique("Sales");
	try {
		const page = await admin.newPage();
		await page.goto("/admin/shared-mailboxes");
		await page.getByRole("button", { name: "New shared mailbox" }).click();
		const dialog = page.getByRole("dialog", { name: "New shared mailbox" });
		await expect(dialog.getByRole("combobox", { name: "Email domain" })).toHaveText("example.com");
		await dialog.getByLabel("Display name").fill(name);
		// The admin types only the part before @.
		await dialog.getByLabel("Address", { exact: true }).fill(`sales-${local}`);
		await dialog.getByRole("button", { name: "Create shared mailbox" }).click();
		await expect(page.getByText(`Shared mailbox ${name} created.`)).toBeVisible();
		const listed = (await (await admin.request.get("/api/v1/directory/team-mailboxes")).json()) as {
			team_mailboxes: { display_name: string; address: string }[];
		};
		expect(listed.team_mailboxes.find((mailbox) => mailbox.display_name === name)?.address).toBe(
			`sales-${local}@example.com`,
		);
	} finally {
		await admin.close();
	}
});

// An owner or an admin gives a shared mailbox an extra address in the settings of the mailbox. The alias
// receives mail at once, and a remove frees the address again.
test("an admin adds an alias to a shared mailbox, and removes it", async ({ browser }) => {
	const admin = await signIn(browser, "tomasz");
	const local = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const name = unique("Returns");
	const alias = `refunds-${local}@example.com`;
	const { team_mailbox: mailbox } = await post<{ team_mailbox: { id: string } }>(
		admin,
		"/api/v1/directory/team-mailboxes",
		{ display_name: name, address: `returns-${local}@example.com` },
	);

	const page = await admin.newPage();
	await page.goto("/admin/shared-mailboxes");
	const card = page.locator("details.admin-card").filter({ hasText: name });
	await card.locator("summary").click();
	await expect(card.getByText("This mailbox has no aliases.")).toBeVisible();
	// The list of domains has an accessible name and selects a saved domain. The admin types only the part before @.
	await expect(card.getByRole("combobox", { name: "Email domain of the alias" })).toHaveText("example.com");
	await card.getByLabel("New alias").fill(`REFUNDS-${local}`);
	await card.getByRole("button", { name: "Add alias" }).click();
	await expect(page.getByText(`${alias} now receives mail for ${name}.`)).toBeVisible();
	await expect(card.getByRole("cell", { name: alias, exact: true })).toBeVisible();
	const listed = await admin.request.get(`/api/v1/directory/mailboxes/${mailbox.id}/aliases`);
	expect(await listed.json()).toMatchObject({ aliases: [{ address: alias }] });

	await card.getByRole("button", { name: `Remove ${alias}` }).click();
	await page.getByRole("dialog").getByRole("button", { name: "Remove alias" }).click();
	await expect(card.getByText("This mailbox has no aliases.")).toBeVisible();
	const after = await admin.request.get(`/api/v1/directory/mailboxes/${mailbox.id}/aliases`);
	expect(await after.json()).toMatchObject({ aliases: [] });
});

// An alias of a shared mailbox is an address that the members can send from. A reply to mail that came to the
// alias comes from the alias.
test("a member sends from an alias of a shared mailbox, and a reply to the alias comes from it", async ({
	browser,
}) => {
	const admin = await signIn(browser, "tomasz");
	const local = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const name = unique("Customers");
	const address = `customers-${local}@example.com`;
	const alias = `hello-${local}@example.com`;
	try {
		const me = await (await admin.request.get("/api/v1/account")).json();
		const { team_mailbox: mailbox } = await post<{ team_mailbox: { id: string } }>(
			admin,
			"/api/v1/directory/team-mailboxes",
			{ display_name: name, address, member_ids: [me.principal.id] },
		);
		await post(admin, `/api/v1/directory/mailboxes/${mailbox.id}/aliases`, { address: alias });

		const page = await admin.newPage();
		await page.goto(`/mail/team/${mailbox.id}/inbox`);
		await page.getByRole("button", { name: "Compose" }).click();
		const composer = page.getByRole("dialog", { name: "New message" });
		const from = composer.getByRole("combobox", { name: "From:" });
		await expect(from).toHaveText(new RegExp(`${name}.*${address}`));
		await from.click();
		await page.getByRole("option", { name: new RegExp(alias) }).click();
		await expect(from).toHaveText(new RegExp(`${name}.*${alias}`));
		const subject = unique("From the alias");
		await composer.getByRole("combobox", { name: "To:" }).fill(me.principal.address);
		await composer.getByLabel("Subject").fill(subject);
		await composer.getByRole("button", { name: "Send" }).click();
		await expect(composer).toHaveCount(0);
		await expect(async () => {
			const query = encodeURIComponent(`in:inbox subject:"${subject}"`);
			const { threads } = await (await admin.request.get(`/api/v1/mail/threads?query=${query}`)).json();
			const thread = await (await admin.request.get(`/api/v1/mail/threads/${threads[0].id}`)).json();
			expect(thread.messages[0].from).toEqual({ name, address: alias });
		}).toPass();

		// Mail to the alias gets a reply from the alias. The person can change it to the primary address.
		// The mail arrives through the outbox. Wait until the shared mailbox has the mail.
		// Then open the inbox one time. A reload of the open message has no list link.
		const question = unique("Question for the alias");
		await post(admin, "/api/v1/mail/messages", { to: [alias], subject: question, text: "Do you ship abroad?" });
		await expect
			.poll(
				async () => {
					const query = encodeURIComponent(`in:inbox subject:"${question}"`);
					const { threads } = await (
						await admin.request.get(`/api/v1/mail/threads?mailbox_id=${mailbox.id}&query=${query}`)
					).json();
					return (threads as unknown[]).length;
				},
				{ timeout: 20_000 },
			)
			.toBe(1);
		await page.goto(`/mail/team/${mailbox.id}/inbox`);
		const row = page.getByRole("link", { name: new RegExp(question) });
		await expect(row).toBeVisible();
		await row.click();
		await page.getByRole("button", { name: "Reply", exact: true }).first().click();
		const reply = page.getByRole("dialog", { name: "Reply" });
		const replyFrom = reply.getByRole("combobox", { name: "From:" });
		await expect(replyFrom).toHaveText(new RegExp(`${name}.*${alias}`));
		await replyFrom.click();
		await expect(page.getByRole("option")).toHaveCount(2);
		await page.keyboard.press("Escape");
		await reply.getByRole("button", { name: "Close" }).first().click();
	} finally {
		await admin.close();
	}
});

// An owner or an admin opens a shared mailbox to everyone with the same control as a shared drive and a room. A
// person who is not a member then has the mailbox in Mail, with only what the access allows.
test("an admin opens a shared mailbox to everyone in the organization, and a person who is not a member reads it", async ({
	browser,
}) => {
	const admin = await signIn(browser, "tomasz");
	const rafael = await signIn(browser, "rafael");
	const name = unique("Facilities");
	const local = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	try {
		const { team_mailbox: mailbox } = await post<{ team_mailbox: { id: string } }>(
			admin,
			"/api/v1/directory/team-mailboxes",
			{ display_name: name, address: `facilities-${local}@example.com` },
		);
		const page = await admin.newPage();
		await page.goto("/admin/shared-mailboxes");
		const card = page.locator("details.admin-card").filter({ hasText: name });
		await card.locator("summary").click();
		const audience = card.getByRole("combobox", { name: `General access to ${name}` });
		await expect(audience).toHaveText("Only members");
		await audience.click();
		await page.getByRole("option", { name: "Everyone in the organization" }).click();
		await expect(page.getByText(`Everyone in the organization can now read in ${name}.`)).toBeVisible();
		const can = card.getByRole("group", { name: `What everyone in the organization can do in ${name}` });
		await expect(can.getByLabel("Read")).toBeDisabled();
		await can.getByLabel("Change").click();
		await expect(can.getByLabel("Change")).toBeChecked();
		await card.getByRole("checkbox", { name: "Agents also have this access" }).check();
		await expect(card.getByText("An agent or a service account cannot send with this access.")).toBeVisible();

		const mail = await rafael.newPage();
		await mail.goto(`/mail/team/${mailbox.id}/inbox`);
		await expect(mail.getByText("You can read and change this shared mailbox. You cannot send from it.")).toBeVisible();
		await mail.goto(`/mail/team/${mailbox.id}/settings`);
		const everyone = mail.getByRole("listitem").filter({ hasText: "Everyone in the organization" });
		await expect(everyone).toContainText("Can read and change");

		await audience.click();
		await page.getByRole("option", { name: "Only members" }).click();
		await expect(page.getByText(`Only the members can use ${name} now.`)).toBeVisible();
		const refused = await rafael.request.get(`/api/v1/mail/threads?mailbox_id=${mailbox.id}`);
		expect(refused.status()).toBe(403);
	} finally {
		await admin.close();
		await rafael.close();
	}
});

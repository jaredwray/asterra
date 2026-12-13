import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";
import { createAgent, deleteAgents } from "../support/agents.ts";
import { signIn, unique } from "../support/chat.ts";
import { BASE_URL } from "../support/server.ts";

// The overview of Mail: the page of `/mail` for a person with more than one mailbox. Each test makes its own
// person, so the mail and the mailboxes of the other tests are not on the page of the test.

const JSON_HEADERS = { origin: BASE_URL, "content-type": "application/json" };

async function post<T>(context: BrowserContext, path: string, data: unknown): Promise<T> {
	const response = await context.request.post(path, { headers: JSON_HEADERS, data });
	expect(response.ok(), `POST ${path}: ${response.status()} ${await response.text()}`).toBe(true);
	return (await response.json()) as T;
}

interface NewPerson {
	context: BrowserContext;
	id: string;
	address: string;
}

/** A new person with only the own mailbox, and a session. An admin of the seed data creates the person. */
async function newPerson(browser: Browser, admin: BrowserContext, options = {}): Promise<NewPerson> {
	const handle = `overview${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const address = `${handle}@example.com`;
	const password = `${handle} local password`;
	const { principal } = await post<{ principal: { id: string } }>(admin, "/api/v1/directory/principals", {
		kind: "human",
		display_name: `Priya ${handle}`,
		address,
		password,
	});
	const context = await browser.newContext(options);
	const session = await context.request.post("/auth/session", { headers: JSON_HEADERS, data: { address, password } });
	expect(session.status(), `sign-in of ${handle}: ${await session.text()}`).toBe(200);
	return { context, id: principal.id, address };
}

/** A new shared mailbox with the person as its member. */
async function teamMailbox(
	admin: BrowserContext,
	member: NewPerson,
	name: string,
	scopes = ["mail.read", "mail.modify", "mail.send"],
): Promise<{ id: string; address: string }> {
	const address = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}@example.com`;
	const { team_mailbox: mailbox } = await post<{ team_mailbox: { id: string } }>(
		admin,
		"/api/v1/directory/team-mailboxes",
		{ display_name: name, address },
	);
	await post(admin, `/api/v1/directory/team-mailboxes/${mailbox.id}/members`, { principal_id: member.id, scopes });
	return { id: mailbox.id, address };
}

async function send(from: BrowserContext, to: string, subject: string): Promise<void> {
	await post(from, "/api/v1/mail/messages", { to: [to], subject, text: "Hello." });
}

const rail = (page: Page) => page.getByRole("navigation", { name: "Products" }).getByRole("link", { name: "Mail" });
const card = (page: Page, name: string) =>
	page
		.getByRole("list", { name: "Your mailboxes" })
		.getByRole("listitem")
		.filter({ has: page.getByRole("heading", { name }) });

test("a person with only the own mailbox keeps the inbox", async ({ browser }) => {
	const admin = await signIn(browser, "tomasz");
	const person = await newPerson(browser, admin);
	try {
		const page = await person.context.newPage();
		await page.goto("/mail/inbox");
		await expect(rail(page)).toHaveAttribute("href", "/mail/inbox");
		await page.goto("/mail");
		await expect(page).toHaveURL(/\/mail\/inbox$/);
		await expect(page.getByRole("link", { name: "Overview", exact: true })).toHaveCount(0);
		// The overview replaced its path, so Back does not return to it.
		await page.goBack();
		await expect(page).toHaveURL(/\/mail\/inbox$/);
	} finally {
		await admin.close();
		await person.context.close();
	}
});

test("a person with a shared mailbox starts on the overview, opens a conversation, and comes back", async ({
	browser,
}) => {
	const admin = await signIn(browser, "tomasz");
	const person = await newPerson(browser, admin);
	try {
		const teamName = unique("Support");
		const team = await teamMailbox(admin, person, teamName);
		const subject = unique("Delivery window");
		await send(admin, team.address, subject);

		const page = await person.context.newPage();
		await page.goto("/mail/inbox");
		await expect(rail(page)).toHaveAttribute("href", "/mail");
		await rail(page).click();
		await expect(page).toHaveURL(/\/mail$/);
		const main = page.getByRole("main");
		await expect(
			main.getByRole("heading", { level: 2, name: /^Good (morning|afternoon|evening), Priya$/ }),
		).toBeVisible();
		await expect(main.getByText("You have 1 unread conversation in 1 mailbox.")).toBeVisible();
		await expect(page.getByRole("link", { name: "Overview", exact: true })).toHaveAttribute("aria-current", "page");

		// The mailbox with unread mail comes before the own mailbox, which is up to date.
		const headings = main.getByRole("list", { name: "Your mailboxes" }).getByRole("heading", { level: 3 });
		await expect(headings).toHaveText([teamName, "My mailbox"]);
		await expect(card(page, "My mailbox")).toContainText("No unread mail.");
		const rows = card(page, teamName).getByRole("list", { name: `Unread conversations in ${teamName}` });
		await expect(rows.getByRole("link")).toHaveCount(1);
		await expect(rows.getByRole("link")).toContainText(subject);
		await expect(rows.getByRole("link")).toContainText("Tomasz");

		await rows.getByRole("link").click();
		await expect(page).toHaveURL(new RegExp(`/mail/team/${team.id}/inbox/thr_`));
		await expect(page.getByRole("heading", { name: subject })).toBeVisible();

		await page.getByRole("link", { name: "Overview", exact: true }).click();
		await expect(page).toHaveURL(/\/mail$/);
		await expect(card(page, teamName)).toContainText("No unread mail.");
		await expect(main.getByText("You are up to date.")).toBeVisible();
	} finally {
		await admin.close();
		await person.context.close();
	}
});

test("a card shows the three newest unread conversations, and links to the rest and to the inbox", async ({
	browser,
}) => {
	const admin = await signIn(browser, "tomasz");
	const person = await newPerson(browser, admin);
	try {
		const team = await teamMailbox(admin, person, unique("Orders"));
		const subjects = [unique("First"), unique("Second"), unique("Third"), unique("Fourth")];
		for (const subject of subjects) await send(admin, team.address, subject);

		const page = await person.context.newPage();
		await page.goto("/mail");
		const head = page.getByRole("link", { name: /Orders .*, shared mailbox, .*, 4 unread conversations$/ });
		await expect(head).toBeVisible();
		const teamCard = page.getByRole("list", { name: "Your mailboxes" }).getByRole("listitem").first();
		const rows = teamCard.getByRole("list", { name: /^Unread conversations in Orders/ }).getByRole("link");
		// The newest first.
		await expect(rows).toHaveCount(3);
		await expect(rows.first()).toContainText(subjects[3] ?? "");

		await teamCard.getByRole("link", { name: /^1 more unread in Orders/ }).click();
		await expect(page).toHaveURL(new RegExp(`/mail/team/${team.id}/search\\?q=is%3Aunread%20in%3Ainbox$`));
		await page.goBack();
		await head.click();
		await expect(page).toHaveURL(new RegExp(`/mail/team/${team.id}/inbox$`));
	} finally {
		await admin.close();
		await person.context.close();
	}
});

test("a read-only member sees the badge, and a conversation that the member opens stays unread", async ({
	browser,
}) => {
	const admin = await signIn(browser, "tomasz");
	const person = await newPerson(browser, admin);
	try {
		const team = await teamMailbox(admin, person, unique("Archive"), ["mail.read"]);
		const subject = unique("Policy");
		await send(admin, team.address, subject);

		const page = await person.context.newPage();
		await page.goto("/mail");
		const head = page.getByRole("link", { name: /Archive .*, shared mailbox, read only, .*, 1 unread conversation$/ });
		await expect(head).toBeVisible();
		await page
			.getByRole("list", { name: /^Unread conversations in Archive/ })
			.getByRole("link")
			.click();
		await expect(page.getByRole("heading", { name: subject })).toBeVisible();
		await page.getByRole("link", { name: "Overview", exact: true }).click();
		await expect(head).toBeVisible();
	} finally {
		await admin.close();
		await person.context.close();
	}
});

test("the mail of an agent that waits for the person is the first section, and opens its review", async ({
	browser,
	request,
}) => {
	const admin = await signIn(browser, "tomasz");
	const person = await newPerson(browser, admin);
	const agents: string[] = [];
	try {
		await teamMailbox(admin, person, unique("Team"));
		const agentName = unique("Courier");
		// The person is the sponsor of the agent. Its policy allows only internal mail, so external mail waits.
		const agent = await createAgent(admin, request, agentName, person.id);
		agents.push(agent.id);
		const subject = unique("Offer");
		const response = await agent.post("/api/v1/mail/messages", {
			to: ["buyer@partner.example"],
			subject,
			text: "The numbers are ready.",
		});
		const held = (await response.json()) as { status: string; draft_id: string };
		expect(held.status).toBe("pending_approval");

		const page = await person.context.newPage();
		await page.goto("/mail");
		const main = page.getByRole("main");
		await expect(main.getByText(/1 message to approve/)).toBeVisible();
		const row = main.getByRole("list", { name: "Mail that waits for your approval" }).getByRole("link");
		await expect(row).toHaveCount(1);
		await expect(row).toContainText(`${agentName} wants to send`);
		await expect(row).toContainText(subject);
		await row.click();
		await expect(page).toHaveURL(new RegExp(`/mail/approvals/${held.draft_id}$`));
	} finally {
		await deleteAgents(admin, agents);
		await admin.close();
		await person.context.close();
	}
});

test("a mailbox that does not load shows the reason and Try again, and the other cards still show", async ({
	browser,
}) => {
	const admin = await signIn(browser, "tomasz");
	const person = await newPerson(browser, admin);
	try {
		const team = await teamMailbox(admin, person, unique("Billing"));
		await send(admin, person.address, unique("For me"));

		const page = await person.context.newPage();
		const failing = (url: URL) =>
			url.pathname === "/api/v1/mail/profile" && url.searchParams.get("mailbox_id") === team.id;
		await page.route(failing, (route) => route.fulfill({ status: 500, body: "{}" }));
		await page.goto("/mail");
		const main = page.getByRole("main");
		await expect(main.getByText("You have 1 unread conversation in 1 mailbox. 1 mailbox did not load.")).toBeVisible();
		await expect(
			card(page, "My mailbox").getByRole("list", { name: "Unread conversations in My mailbox" }),
		).toBeVisible();
		const problem = main.getByRole("alert").filter({ hasText: "This mailbox did not load." });
		await expect(problem).toBeVisible();

		await page.unroute(failing);
		await problem.getByRole("button", { name: "Try again" }).click();
		await expect(problem).toHaveCount(0);
		await expect(main.getByText("You have 1 unread conversation in 1 mailbox.")).toBeVisible();
	} finally {
		await admin.close();
		await person.context.close();
	}
});

test("a person whose last shared mailbox ends goes to the inbox", async ({ browser }) => {
	const admin = await signIn(browser, "tomasz");
	const person = await newPerson(browser, admin);
	try {
		const team = await teamMailbox(admin, person, unique("Temp"));
		const page = await person.context.newPage();
		await page.goto("/mail");
		await expect(page.getByRole("list", { name: "Your mailboxes" })).toBeVisible();

		const removed = await admin.request.delete(`/api/v1/directory/team-mailboxes/${team.id}/members/${person.id}`, {
			headers: { origin: BASE_URL },
		});
		expect(removed.ok(), await removed.text()).toBe(true);
		// A focus of the window reads the mailboxes and the counts again.
		await page.evaluate(() => window.dispatchEvent(new Event("focus")));
		await expect(page).toHaveURL(/\/mail\/inbox$/);
	} finally {
		await admin.close();
		await person.context.close();
	}
});

test("an admin sees the agent mailboxes as rows, and the page reads nothing of them", async ({ browser, request }) => {
	const admin = await signIn(browser, "tomasz");
	const agents: string[] = [];
	try {
		const agentName = unique("Indexer");
		const agent = await createAgent(admin, request, agentName);
		agents.push(agent.id);
		const page = await admin.newPage();
		const reads: string[] = [];
		page.on("request", (sent) => {
			const url = new URL(sent.url());
			if (url.pathname.startsWith("/api/v1/mail/")) reads.push(url.searchParams.get("mailbox_id") ?? "");
		});
		await page.goto("/mail");
		const section = page.getByRole("list", { name: "Agent mailboxes" });
		await expect(section).toBeVisible();
		const show = page.getByRole("button", { name: /^Show \d+ more agent mailbox/ });
		if (await show.isVisible()) await show.click();
		const row = section.getByRole("link", { name: new RegExp(`^${agentName}, agent, `) });
		await expect(row).toBeVisible();
		expect(reads).not.toContain(agent.id);
		await row.click();
		await expect(page).toHaveURL(new RegExp(`/mail/agent/${agent.id}/inbox$`));
	} finally {
		await deleteAgents(admin, agents);
		await admin.close();
	}
});

test("on a phone, the overview has one column and nothing scrolls sideways", async ({ browser }) => {
	const admin = await signIn(browser, "tomasz");
	const person = await newPerson(browser, admin, { viewport: { width: 320, height: 700 } });
	try {
		await teamMailbox(admin, person, unique("Field crew with a long name for the narrow screen"));
		const page = await person.context.newPage();
		await page.goto("/mail");
		const cards = page.getByRole("list", { name: "Your mailboxes" }).getByRole("listitem");
		await expect(cards).toHaveCount(2);
		const [first, second] = [await cards.nth(0).boundingBox(), await cards.nth(1).boundingBox()];
		expect(first && second && second.y >= first.y + first.height).toBe(true);
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
	} finally {
		await admin.close();
		await person.context.close();
	}
});

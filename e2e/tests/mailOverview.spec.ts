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

/** Delivers one message from outside through the local inbound endpoint of wrangler dev. */
async function receive(context: BrowserContext, from: string, to: string, subject: string): Promise<void> {
	const raw = [
		`From: ${from}`,
		`To: ${to}`,
		`Subject: ${subject}`,
		`Date: ${new Date().toUTCString()}`,
		`Message-ID: <${Date.now().toString(36)}${Math.random().toString(36).slice(2)}@outside.example>`,
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Hello from outside.",
		"",
	].join("\r\n");
	const query = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
	const response = await context.request.post(`/cdn-cgi/local/email?${query}`, { data: raw });
	expect(response.ok(), `inbound mail: ${response.status()} ${await response.text()}`).toBe(true);
}

// The calls of the page, for `page.route` and for the counts of the requests.
const isList = (url: URL) => url.pathname === "/api/v1/mail/mailboxes";
const isProfile = (mailboxId: string) => (url: URL) =>
	url.pathname === "/api/v1/mail/profile" && url.searchParams.get("mailbox_id") === mailboxId;
/** The read of the unread conversations of a card. The thread list of a mail view has a different query. */
const isCardThreads = (mailboxId: string) => (url: URL) =>
	url.pathname === "/api/v1/mail/threads" &&
	url.searchParams.get("mailbox_id") === mailboxId &&
	url.searchParams.get("query") === "is:unread in:inbox";

/** The requests for the chunk of the overview (its script and its style sheet) that the page sent. */
function overviewChunks(page: Page): string[] {
	const chunks: string[] = [];
	page.on("request", (sent) => {
		if (/\/MailOverview-[^/]+$/.test(new URL(sent.url()).pathname)) chunks.push(sent.url());
	});
	return chunks;
}

const rail = (page: Page) => page.getByRole("navigation", { name: "Products" }).getByRole("link", { name: "Mail" });
/** The chevron of a mailbox row of the sidebar: `aria-expanded` tells if the folders of the mailbox show. */
const folders = (page: Page, name: string) =>
	page
		.getByRole("navigation", { name: "Mailboxes, folders and labels" })
		.getByRole("button", { name: `Folders and labels of ${name}` });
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
		const chunks = overviewChunks(page);
		await page.goto("/mail/inbox");
		await expect(rail(page)).toHaveAttribute("href", "/mail/inbox");
		await page.goto("/mail");
		await expect(page).toHaveURL(/\/mail\/inbox$/);
		await expect(page.getByRole("link", { name: "Overview", exact: true })).toHaveCount(0);
		// The page waits for the list of the mailboxes, so this person does not load the chunk of the overview.
		expect(chunks).toEqual([]);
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
		const chunks = overviewChunks(page);
		await page.goto("/mail/inbox");
		await expect(rail(page)).toHaveAttribute("href", "/mail");
		await rail(page).click();
		await expect(page).toHaveURL(/\/mail$/);
		await expect(rail(page)).toHaveAttribute("aria-current", "true");
		const main = page.getByRole("main");
		await expect(
			main.getByRole("heading", { level: 2, name: /^Good (morning|afternoon|evening), Priya$/ }),
		).toBeVisible();
		await expect(main.getByText("You have 1 unread conversation in 1 mailbox.")).toBeVisible();
		await expect(page.getByRole("link", { name: "Overview", exact: true })).toHaveAttribute("aria-current", "page");
		// The check of the chunk in the test above reads these names.
		expect(chunks.length).toBeGreaterThan(0);
		// The page shows each mailbox, so the sidebar shows the folders of no mailbox.
		const nav = page.getByRole("navigation", { name: "Mailboxes, folders and labels" });
		await expect(folders(page, "My mailbox")).toHaveAttribute("aria-expanded", "false");
		await expect(folders(page, teamName)).toHaveAttribute("aria-expanded", "false");
		await expect(nav.getByRole("link", { name: "Inbox" })).toHaveCount(0);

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
		// The open mailbox is expanded. The person also expands the own mailbox.
		await expect(folders(page, teamName)).toHaveAttribute("aria-expanded", "true");
		await folders(page, "My mailbox").click();
		await expect(folders(page, "My mailbox")).toHaveAttribute("aria-expanded", "true");

		// The overview collapses each row again, also the row that the person expanded.
		await page.getByRole("link", { name: "Overview", exact: true }).click();
		await expect(page).toHaveURL(/\/mail$/);
		await expect(folders(page, "My mailbox")).toHaveAttribute("aria-expanded", "false");
		await expect(folders(page, teamName)).toHaveAttribute("aria-expanded", "false");
		// A chevron still expands its mailbox there.
		await folders(page, teamName).click();
		await expect(nav.getByRole("link", { name: "Inbox" })).toHaveAttribute("href", `/mail/team/${team.id}/inbox`);
		await expect(card(page, teamName)).toContainText("No unread mail.");
		await expect(main.getByText("You are up to date.")).toBeVisible();
	} finally {
		await admin.close();
		await person.context.close();
	}
});

test("the sidebar shows no folders on the overview while the list of the mailboxes loads", async ({ browser }) => {
	const admin = await signIn(browser, "tomasz");
	const person = await newPerson(browser, admin);
	try {
		const teamName = unique("Dispatch");
		await teamMailbox(admin, person, teamName);
		const page = await person.context.newPage();
		// The test holds the list of the mailboxes, so the page stays in the state before the list.
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		await page.route(isList, async (route) => {
			await held;
			await route.continue();
		});
		await page.goto("/mail");
		const nav = page.getByRole("navigation", { name: "Mailboxes, folders and labels" });
		await expect(nav.getByRole("link", { name: "Overview", exact: true })).toBeVisible();
		await expect(page.getByRole("main").getByText("Loading…")).toBeVisible();
		// The mailbox rows that come are collapsed, so the folders of the own mailbox do not show first.
		await expect(nav.getByRole("link", { name: "Inbox" })).toHaveCount(0);

		release();
		await expect(folders(page, "My mailbox")).toHaveAttribute("aria-expanded", "false");
		await expect(folders(page, teamName)).toHaveAttribute("aria-expanded", "false");
		await expect(nav.getByRole("link", { name: "Inbox" })).toHaveCount(0);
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
		// The badge is not in the accessibility tree. The link has its reason as the description and as the tooltip.
		const reason =
			"You can read this mailbox. You cannot change it or send from it, and the conversations that you open stay unread.";
		await expect(head).toHaveAccessibleDescription(reason);
		await expect(head).toHaveAttribute("title", reason);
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
		const failing = isProfile(team.id);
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
		await expect(main.getByText("You have 1 unread conversation in 1 mailbox.", { exact: true })).toBeVisible();
	} finally {
		await admin.close();
		await person.context.close();
	}
});

test("a list of mailboxes that does not load shows Try again and a link to the inbox", async ({ browser }) => {
	const admin = await signIn(browser, "tomasz");
	const person = await newPerson(browser, admin);
	try {
		const teamName = unique("Depot");
		await teamMailbox(admin, person, teamName);
		const page = await person.context.newPage();
		await page.route(isList, (route) => route.fulfill({ status: 500, body: "{}" }));
		await page.goto("/mail");
		const main = page.getByRole("main");
		await expect(main.getByText("Your mailboxes did not load.")).toBeVisible();
		const problem = main.getByRole("alert").filter({ hasText: "Mail did not get the list of your mailboxes." });
		await expect(problem).toBeVisible();
		await expect(problem.getByRole("link", { name: "Go to the inbox" })).toHaveAttribute("href", "/mail/inbox");

		await page.unroute(isList);
		await problem.getByRole("button", { name: "Try again" }).click();
		await expect(card(page, teamName)).toBeVisible();
		await expect(problem).toHaveCount(0);
	} finally {
		await admin.close();
		await person.context.close();
	}
});

test("a person whose last shared mailbox ends goes to the inbox, without a focus of the window", async ({
	browser,
}) => {
	const admin = await signIn(browser, "tomasz");
	const person = await newPerson(browser, admin);
	try {
		const team = await teamMailbox(admin, person, unique("Temp"));
		const page = await person.context.newPage();
		// The access ends between the list of the mailboxes and the read of the counts. The list of the page thus
		// has the mailbox, and only the answer of the read tells the page that the person cannot use it.
		let ended = false;
		await page.route(isProfile(team.id), async (route) => {
			if (!ended) {
				ended = true;
				const removed = await admin.request.delete(`/api/v1/directory/team-mailboxes/${team.id}/members/${person.id}`, {
					headers: { origin: BASE_URL },
				});
				expect(removed.ok(), await removed.text()).toBe(true);
			}
			const response = await route.fetch();
			expect(response.status()).toBe(403);
			await route.fulfill({ response });
		});
		await page.goto("/mail");
		await expect(page).toHaveURL(/\/mail\/inbox$/);
		expect(ended).toBe(true);
	} finally {
		await admin.close();
		await person.context.close();
	}
});

test("a card whose conversations the person cannot read asks for the list one time and does not read again", async ({
	browser,
}) => {
	const admin = await signIn(browser, "tomasz");
	const person = await newPerson(browser, admin);
	try {
		const team = await teamMailbox(admin, person, unique("Vault"));
		await send(admin, team.address, unique("Sealed"));

		const page = await person.context.newPage();
		const cardThreads = isCardThreads(team.id);
		let lists = 0;
		let reads = 0;
		page.on("request", (sent) => {
			const url = new URL(sent.url());
			if (isList(url)) lists += 1;
			if (cardThreads(url)) reads += 1;
		});
		await page.route(cardThreads, (route) =>
			route.fulfill({
				status: 403,
				contentType: "application/json",
				body: JSON.stringify({ code: "forbidden", title: "Forbidden", status: 403 }),
			}),
		);
		await page.goto("/mail");
		const main = page.getByRole("main");
		await expect(main.getByText("You have 1 unread conversation in 1 mailbox.", { exact: true })).toBeVisible();
		await expect.poll(() => lists).toBe(2);

		// New mail in the own mailbox changes the counts of the page. The version of the shared mailbox does not
		// change, so its card does not read its conversations again.
		await send(admin, person.address, unique("For me"));
		await expect(main.getByText("You have 2 unread conversations in 2 mailboxes.", { exact: true })).toBeVisible({
			timeout: 30_000,
		});
		expect(reads).toBe(1);
		expect(lists).toBe(2);
	} finally {
		await admin.close();
		await person.context.close();
	}
});

test("Show more shows the rest of the cards and of the agent rows, and the focus goes to the first new one", async ({
	browser,
}) => {
	const admin = await signIn(browser, "tomasz");
	const person = await newPerson(browser, admin);
	try {
		// The own mailbox and 7 shared mailboxes: 2 cards more than the 6 that show.
		for (let index = 0; index < 7; index += 1) await teamMailbox(admin, person, unique(`Crew ${index}`));
		const page = await person.context.newPage();
		// The person is not an admin, so the list has no agent mailbox. The page reads nothing for an agent row, so
		// 7 rows that the test adds to the list are sufficient: 1 row more than the 6 that show.
		await page.route(isList, async (route) => {
			const response = await route.fetch();
			const body = (await response.json()) as { mailboxes: unknown[] };
			for (let index = 0; index < 7; index += 1) {
				body.mailboxes.push({
					id: `prn_01JD${"0".repeat(21)}${index}`,
					kind: "agent",
					address: `robot-${index}@example.com`,
					display_name: `Robot ${index}`,
					service: false,
					scopes: ["mail.read"],
					aliases: [],
				});
			}
			await route.fulfill({ response, json: body });
		});
		await page.goto("/mail");

		const cards = page.getByRole("list", { name: "Your mailboxes" }).getByRole("listitem");
		await expect(cards).toHaveCount(6);
		await page.getByRole("button", { name: "Show 2 more mailboxes" }).click();
		await expect(cards).toHaveCount(8);
		await expect(cards.nth(6).getByRole("heading", { level: 3 }).getByRole("link")).toBeFocused();

		const rows = page.getByRole("list", { name: "Agent mailboxes" }).getByRole("link");
		await expect(rows).toHaveCount(6);
		await page.getByRole("button", { name: "Show 1 more agent mailbox" }).click();
		await expect(rows).toHaveCount(7);
		await expect(rows.nth(6)).toBeFocused();
	} finally {
		await admin.close();
		await person.context.close();
	}
});

test("a card links to the Screener of its mailbox when a sender waits there", async ({ browser }) => {
	const admin = await signIn(browser, "tomasz");
	const person = await newPerson(browser, admin);
	try {
		const teamName = unique("Leads");
		const team = await teamMailbox(admin, person, teamName);
		// The default of the organization is for each mailbox, so the test turns the Screener on in its mailbox only.
		await post(person.context, "/api/v1/mail/mailbox-settings", { mailbox_id: team.id, screener: "on" });
		await receive(person.context, `stranger-${Date.now().toString(36)}@outside.example`, team.address, unique("Pitch"));
		// Mail arrives through a queue.
		await expect
			.poll(
				async () => {
					const profile = await person.context.request.get(`/api/v1/mail/profile?mailbox_id=${team.id}`);
					return ((await profile.json()) as { screener_pending: number }).screener_pending;
				},
				{ timeout: 30_000 },
			)
			.toBe(1);

		const page = await person.context.newPage();
		await page.goto("/mail");
		await expect(page.getByRole("main").getByText("You have 1 sender in the Screener.")).toBeVisible();
		await card(page, teamName)
			.getByRole("link", { name: `1 sender waits in the Screener of ${teamName}` })
			.click();
		await expect(page).toHaveURL(new RegExp(`/mail/team/${team.id}/screener$`));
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

test("the overview has one column on a phone and two columns on a wide screen, and nothing scrolls sideways", async ({
	browser,
}) => {
	const admin = await signIn(browser, "tomasz");
	const person = await newPerson(browser, admin, { viewport: { width: 320, height: 700 } });
	try {
		const teamName = unique("Field crew with a long name for the narrow screen");
		const team = await teamMailbox(admin, person, teamName);
		await send(admin, team.address, unique("Route"));
		const page = await person.context.newPage();
		await page.goto("/mail");
		// Only the cards: a card with unread mail has list items of its own.
		const cards = page.getByRole("list", { name: "Your mailboxes" }).locator("> li");
		await expect(cards).toHaveCount(2);
		const [first, second] = [await cards.nth(0).boundingBox(), await cards.nth(1).boundingBox()];
		expect(first && second && second.y >= first.y + first.height).toBe(true);
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
		// A row of a conversation is a touch target.
		const row = await card(page, teamName)
			.getByRole("list", { name: `Unread conversations in ${teamName}` })
			.getByRole("link")
			.boundingBox();
		expect(row?.height).toBeGreaterThanOrEqual(44);

		await page.setViewportSize({ width: 1280, height: 800 });
		await expect.poll(async () => (await cards.nth(1).boundingBox())?.y).toBe((await cards.nth(0).boundingBox())?.y);
	} finally {
		await admin.close();
		await person.context.close();
	}
});

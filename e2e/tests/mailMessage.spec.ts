import { type BrowserContext, expect, test } from "@playwright/test";
import { signIn, unique } from "../support/chat.ts";
import { loadMailListUntil } from "../support/mail.ts";
import { BASE_URL } from "../support/server.ts";

const JSON_HEADERS = { origin: BASE_URL, "content-type": "application/json" };

/** Calls a POST operation with the session of the context, and returns its result. */
async function post<T>(context: BrowserContext, path: string, data: unknown): Promise<T> {
	const response = await context.request.post(path, { headers: JSON_HEADERS, data });
	expect(response.ok(), `POST ${path}: ${response.status()} ${await response.text()}`).toBe(true);
	return (await response.json()) as T;
}

/**
 * Delivers one message from outside through the local inbound endpoint of wrangler dev.
 *
 * @param html The HTML body. Without it, the message is plain text.
 */
async function receive(
	context: BrowserContext,
	from: string,
	to: string,
	subject: string,
	html?: string,
): Promise<void> {
	const raw = [
		`From: ${from}`,
		`To: ${to}`,
		`Subject: ${subject}`,
		`Date: ${new Date().toUTCString()}`,
		`Message-ID: <${Date.now().toString(36)}${Math.random().toString(36).slice(2)}@outside.example>`,
		"MIME-Version: 1.0",
		`Content-Type: ${html === undefined ? "text/plain" : "text/html"}; charset=utf-8`,
		"",
		html ?? "Hello from outside.",
		"",
	].join("\r\n");
	const query = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
	const response = await context.request.post(`/cdn-cgi/local/email?${query}`, { data: raw });
	expect(response.ok(), `inbound mail: ${response.status()} ${await response.text()}`).toBe(true);
}

// The header of an open message. The copy button next to the address of the sender shows when the pointer is on
// the header, and puts the address alone on the clipboard. The button is outside the toggle, so a click on it
// keeps the message open. The toggle covers the header: a click on the date closes the message, and a click on
// the recipients, which cover the bottom of the header, does not.
test("a member copies the address of the sender from the header of an open message", async ({ browser }) => {
	const admin = await signIn(browser, "tomasz");
	const member = await signIn(browser, "rafael");
	const local = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const address = `copy-${local}@example.com`;
	const sender = `ada-${local}@outside.example`;
	const subject = unique("Copy the sender");
	try {
		await member.grantPermissions(["clipboard-read", "clipboard-write"]);
		const me = await (await member.request.get("/api/v1/account")).json();
		const { team_mailbox: mailbox } = await post<{ team_mailbox: { id: string } }>(
			admin,
			"/api/v1/directory/team-mailboxes",
			{ display_name: unique("Copy"), address, member_ids: [me.principal.id] },
		);
		await receive(member, `Ada Sender <${sender}>`, address, subject);

		const page = await member.newPage();
		await loadMailListUntil(page, page.getByText(subject), () => page.goto(`/mail/team/${mailbox.id}/inbox`), 30_000);
		await page.getByText(subject).click();

		const message = page.getByRole("main").getByRole("article");
		const toggle = message.getByRole("button", { name: "Ada Sender", exact: true });
		const copy = message.getByRole("button", { name: `Copy the address ${sender}` });
		await expect(toggle).toHaveAttribute("aria-expanded", "true");
		// The address and the date are outside the toggle, so they are its description.
		const fullDate = await message.locator("time").textContent();
		await expect(toggle).toHaveAccessibleDescription(`<${sender}> ${fullDate}`);
		await expect(copy).toHaveCSS("opacity", "0");

		await toggle.hover();
		await expect(copy).toHaveCSS("opacity", "1");
		await copy.click();
		await expect(message.getByRole("button", { name: `Copied ${sender}` })).toBeVisible();
		expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(sender);
		await expect(toggle).toHaveAttribute("aria-expanded", "true");

		await message.getByText(address, { exact: true }).click();
		await expect(toggle).toHaveAttribute("aria-expanded", "true");

		// A real click at the date: the toggle is on top of the date, so a click on the date element is not possible.
		const date = await message.locator("time").boundingBox();
		if (!date) throw new Error("The date of the message is not on the page.");
		await page.mouse.click(date.x + date.width / 2, date.y + date.height / 2);
		await expect(message.getByRole("button", { expanded: false })).toBeVisible();
		await expect(message.getByRole("button", { name: /^(Copy the address|Copied) / })).toHaveCount(0);
	} finally {
		await admin.close();
		await member.close();
	}
});

// A person can have more than one address. The To line of an open message tells which address got the mail, so
// the reader does not show as "me".
test("an open message shows the address of the reader in the To line", async ({ browser }) => {
	const sender = await signIn(browser, "rafael");
	const reader = await signIn(browser, "meiling");
	const subject = unique("To the reader");
	try {
		const me = await (await reader.request.get("/api/v1/account")).json();
		await post(sender, "/api/v1/mail/messages", { to: [me.principal.address], subject, text: "Hello." });

		const page = await reader.newPage();
		await loadMailListUntil(page, page.getByText(subject), () => page.goto("/mail/inbox"), 30_000);
		await page.getByText(subject).click();

		const message = page.getByRole("main").getByRole("article");
		await expect(message.getByRole("definition").first()).toContainText(me.principal.address);
	} finally {
		await sender.close();
		await reader.close();
	}
});

// The layout of a receipt: a table with a label column of width 100% and an amount column. The amount column
// gets the smallest width that its text can have. If a word can break at each character, that width is one
// character, and the amount shows one character on each line.
const RECEIPT_HTML = [
	'<table width="100%"><tr><td align="center">',
	'<table width="600" style="width:600px"><tr><td style="padding:24px">',
	'<table style="width:100%"><tr>',
	'<td style="width:100%">Payment to Example</td>',
	'<td width="8">&nbsp;</td>',
	'<td align="right" valign="top">$110.55</td>',
	"</tr></table>",
	"</td></tr></table>",
	"</td></tr></table>",
].join("");

test("a table column of an HTML message shows its text on one line", async ({ browser }) => {
	const admin = await signIn(browser, "tomasz");
	const member = await signIn(browser, "rafael");
	const local = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const address = `receipt-${local}@example.com`;
	const subject = unique("Your receipt");
	try {
		const me = await (await member.request.get("/api/v1/account")).json();
		const { team_mailbox: mailbox } = await post<{ team_mailbox: { id: string } }>(
			admin,
			"/api/v1/directory/team-mailboxes",
			{ display_name: unique("Receipts"), address, member_ids: [me.principal.id] },
		);
		await receive(member, `Example Pay <pay-${local}@outside.example>`, address, subject, RECEIPT_HTML);

		const page = await member.newPage();
		await loadMailListUntil(page, page.getByText(subject), () => page.goto(`/mail/team/${mailbox.id}/inbox`), 30_000);
		await page.getByText(subject).click();

		const frame = page.getByRole("main").frameLocator("iframe.message-frame");
		const amount = frame.getByText("$110.55", { exact: true });
		await expect(amount).toBeVisible();
		const box = await amount.boundingBox();
		if (!box) throw new Error("The amount is not in the frame.");
		// One line of the frame text is 21px high. Seven lines, one for each character, are 147px high.
		expect(box.height).toBeLessThan(30);
	} finally {
		await admin.close();
		await member.close();
	}
});

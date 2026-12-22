import { type Browser, type BrowserContext, expect, test } from "@playwright/test";
import { createRoom, post, reply, signIn } from "../support/chat.ts";
import { BASE_URL } from "../support/server.ts";

// The home page of Chat: the page without an open room. Each test makes its own person, so the rooms, the
// threads and the mentions of the other tests are not on the page of the test.

const JSON_HEADERS = { origin: BASE_URL, "content-type": "application/json" };

interface NewPerson {
	context: BrowserContext;
	id: string;
	/** The first name: the greeting shows it. */
	first: string;
	/** The name of the person in a mention: the first part of the address. */
	handle: string;
}

/** A new person in no room, with a session. An admin of the seed data creates the person. */
async function newPerson(browser: Browser, admin: BrowserContext): Promise<NewPerson> {
	const handle = `home${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const first = "Priya";
	const password = `${handle} local password`;
	const created = await admin.request.post("/api/v1/directory/principals", {
		headers: JSON_HEADERS,
		data: { kind: "human", display_name: `${first} ${handle}`, address: `${handle}@example.com`, password },
	});
	expect(created.ok(), `create ${handle}: ${created.status()} ${await created.text()}`).toBe(true);
	const { principal } = (await created.json()) as { principal: { id: string } };
	const context = await browser.newContext();
	const session = await context.request.post("/auth/session", {
		headers: JSON_HEADERS,
		data: { address: `${handle}@example.com`, password },
	});
	expect(session.status(), `sign-in of ${handle}: ${await session.text()}`).toBe(200);
	return { context, id: principal.id, first, handle };
}

/** A name of a room that no other test uses. It has no space, so a mention line can show it after "#". */
function roomName(prefix: string): string {
	return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

test("a person in no room gets a welcome with the three ways to start", async ({ browser }) => {
	const tomasz = await signIn(browser, "tomasz");
	const person = await newPerson(browser, tomasz);
	const page = await person.context.newPage();
	await page.goto("/chat");
	const main = page.getByRole("main");
	await expect(main.getByRole("heading", { name: `Welcome to Chat, ${person.first}` })).toBeVisible();
	// The page has no list of a person with rooms.
	await expect(main.getByRole("heading", { name: "Threads" })).toHaveCount(0);

	const starts = main.getByRole("list", { name: "Ways to start" });
	await starts.getByRole("button", { name: "New room", exact: true }).click();
	const newRoom = page.getByRole("dialog", { name: "New room" });
	// A new room is open to everyone. The person can make it a room for its members only.
	const access = newRoom.getByRole("combobox", { name: "General access to the new room" });
	await expect(access).toHaveText("Everyone in the organization");
	await access.click();
	await page.getByRole("option", { name: "Only members" }).click();
	await expect(newRoom.getByText("Only the members can see this room.")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(newRoom).toHaveCount(0);

	await starts.getByRole("button", { name: "New direct message", exact: true }).click();
	const newDm = page.getByRole("dialog", { name: "New direct message" });
	await expect(newDm).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(newDm).toHaveCount(0);

	await main.getByRole("button", { name: /^Jump to…/ }).click();
	const switcher = page.getByRole("dialog", { name: "Jump to room or person" });
	await expect(switcher).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(switcher).toHaveCount(0);

	// The person joins a public room from the page. Then the page is the home of a person with a room.
	const name = roomName("Welcome");
	const roomId = await createRoom(tomasz, name);
	await starts.getByRole("button", { name: "Find an open room", exact: true }).click();
	const browse = page.getByRole("dialog", { name: "Open rooms" });
	await browse.getByRole("searchbox").fill(name);
	await browse.getByRole("searchbox").press("Enter");
	// The list can show each public room until the search answers. Join is the button in the row of the room.
	await browse.getByRole("listitem").filter({ hasText: name }).getByRole("button", { name: "Join" }).click();
	await expect(page).toHaveURL(new RegExp(`/chat/${roomId}$`));
	await page.goBack();
	await expect(
		main.getByRole("heading", { name: new RegExp(`^Good (morning|afternoon|evening), ${person.first}$`) }),
	).toBeVisible();
	await expect(main.getByRole("list", { name: "Recent conversations" }).getByRole("link", { name })).toBeVisible();
});

test("a reply in a thread that the person follows shows on the home, and a click opens that thread", async ({
	browser,
}) => {
	const tomasz = await signIn(browser, "tomasz");
	const person = await newPerson(browser, tomasz);
	const name = roomName("Home-threads");
	const roomId = await createRoom(tomasz, name, [person.context]);
	const parent = await post(person.context, roomId, `start ${roomName("thread")}`);
	const answer = await reply(tomasz, roomId, parent.id, `answer ${roomName("reply")}`);

	const page = await person.context.newPage();
	await page.goto("/chat");
	const main = page.getByRole("main");
	await expect(main.locator(".chat-home-summary")).toContainText("new replies in 1 thread");
	const card = main.getByRole("list", { name: "Threads that you follow" }).getByRole("link");
	// The person follows one thread. The card has its room, its first message, the newest reply and its author.
	await expect(card).toHaveCount(1);
	await expect(card).toContainText(name);
	await expect(card).toContainText(parent.text);
	await expect(card).toContainText(`Tomasz: ${answer.text}`);
	await expect(card).toContainText("Replies from Tomasz");
	await expect(card).toContainText("1 new reply");
	// The card is a link to the reply, so a new tab opens the thread too.
	await expect(card).toHaveAttribute("href", `/chat/${roomId}/${parent.seq}/${answer.seq}`);

	// The panel moves the read marker after it loads the follow of the person: a Back before that reads nothing.
	const marked = page.waitForResponse(
		(response) =>
			response.request().method() === "POST" &&
			response.url().endsWith(`/api/v1/chat/rooms/${roomId}/messages/${parent.id}/read`) &&
			response.ok(),
	);
	await card.click();
	await expect(page).toHaveURL(new RegExp(`/chat/${roomId}/${parent.seq}/${answer.seq}$`));
	await expect(page.getByRole("complementary", { name: "Thread" })).toContainText(answer.text);
	await marked;

	// Back shows the home again. The person read the reply in the thread, so the thread has no new reply.
	await page.goBack();
	await expect(page).toHaveURL(/\/chat$/);
	await expect(card).toContainText(parent.text);
	await expect(card).not.toContainText("new reply");
	await expect(main.getByRole("link", { name: "All threads" })).toHaveAttribute("href", "/chat/threads");
});

test("a new message moves a room to the unread list with its text, and the row opens the room", async ({ browser }) => {
	const tomasz = await signIn(browser, "tomasz");
	const person = await newPerson(browser, tomasz);
	const name = roomName("Home-unread");
	const roomId = await createRoom(tomasz, name, [person.context]);

	const page = await person.context.newPage();
	await page.goto("/chat");
	const main = page.getByRole("main");
	const recent = main.getByRole("list", { name: "Recent conversations" }).getByRole("link", { name });
	await expect(recent).toContainText("No messages yet");
	await expect(main.locator(".chat-home-summary")).toHaveText("You are up to date.");

	// The page is open. The events socket brings the message, and the page reads its text.
	const message = await post(tomasz, roomId, `news ${roomName("text")}`);
	const unread = main.getByRole("list", { name: "Unread conversations" }).getByRole("link", { name });
	await expect(unread).toContainText(`Tomasz: ${message.text}`);
	await expect(unread).toContainText("1 unread message");
	await expect(recent).toHaveCount(0);
	await expect(main.locator(".chat-home-summary")).toHaveText("You have new messages in 1 conversation.");

	await unread.click();
	await expect(page).toHaveURL(new RegExp(`/chat/${roomId}$`));
	await expect(page.locator(".chat-message").filter({ hasText: message.text })).toBeVisible();
});

test("a mention shows on the home with its text, and its row opens the message", async ({ browser }) => {
	const tomasz = await signIn(browser, "tomasz");
	const person = await newPerson(browser, tomasz);
	const name = roomName("Home-mention");
	const roomId = await createRoom(tomasz, name, [person.context]);
	const message = await post(tomasz, roomId, `@${person.handle} please read ${roomName("this")}`);
	expect(message.mentions).toEqual([person.id]);

	const page = await person.context.newPage();
	await page.goto("/chat");
	const main = page.getByRole("main");
	// The room has the badge of a mention, with the two counts as text.
	const unread = main.getByRole("list", { name: "Unread conversations" }).getByRole("link", { name });
	await expect(unread).toContainText("1 mention of you, 1 unread message");

	const item = main.getByRole("list", { name: "Mentions and reactions" }).getByRole("link");
	await expect(item).toHaveCount(1);
	await expect(item).toContainText(`Tomasz Wieczorek mentioned you in #${name}`);
	await expect(item).toContainText(message.text);
	await expect(item).toContainText("Unread");
	await item.click();
	await expect(page).toHaveURL(new RegExp(`/chat/${roomId}/${message.seq}$`));
	await expect(page.locator(".chat-message-marked .chat-text")).toHaveText(message.text);

	// The click marked the item as read.
	await page.goBack();
	await expect(item).toContainText(message.text);
	await expect(item).not.toContainText("Unread");
});

test("the home has one column on a phone, and no part is wider than the screen", async ({ browser }) => {
	const tomasz = await signIn(browser, "tomasz");
	const person = await newPerson(browser, tomasz);
	const name = roomName("Home-phone-a-long-name-that-does-not-fit-in-one-line");
	const roomId = await createRoom(tomasz, name, [person.context]);
	const parent = await post(person.context, roomId, `start ${"long ".repeat(60)}`);
	await reply(tomasz, roomId, parent.id, `answer ${"long ".repeat(60)}`);

	const page = await person.context.newPage();
	await page.setViewportSize({ width: 320, height: 640 });
	await page.goto("/chat");
	const main = page.getByRole("main");
	const card = main.getByRole("list", { name: "Threads that you follow" }).getByRole("link");
	await expect(card).toContainText("1 new reply");
	await expect(main.getByRole("list", { name: "Recent conversations" }).getByRole("link", { name })).toBeVisible();
	// The lists are one below the other: the threads, then the conversations.
	const threads = await main.getByRole("heading", { name: "Threads" }).boundingBox();
	const rooms = await main.getByRole("heading", { name: "Unread" }).boundingBox();
	expect(rooms?.y).toBeGreaterThan(threads?.y ?? Number.POSITIVE_INFINITY);
	expect(rooms?.x).toBe(threads?.x);
	// No part of the page scrolls sideways.
	const wide = await page.evaluate(() => {
		const home = document.querySelector(".chat-home");
		return [
			document.documentElement.scrollWidth - window.innerWidth,
			(home?.scrollWidth ?? 0) - (home?.clientWidth ?? 0),
		];
	});
	expect(wide).toEqual([0, 0]);
	// The menu button opens the drawer with the rooms, as on each page of Chat.
	await page.getByRole("button", { name: "Main menu" }).click();
	await expect(page.getByRole("navigation", { name: "Rooms" }).getByRole("link", { name })).toBeVisible();
});

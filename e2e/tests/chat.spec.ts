import { type BrowserContext, devices, expect, type Page, type Route, test } from "@playwright/test";
import {
	composer,
	createRoom,
	editorReady,
	fill,
	markRead,
	newest,
	openRoom,
	post,
	postMarkdown,
	react,
	reply,
	rowsWithText,
	signIn,
	threadFollow,
	unique,
	waitingRecords,
} from "../support/chat.ts";

// The Chat flows of jaredwray/soldock#101. Each test makes its own room, so the tests can run at the
// same time. The people come from the seed data.

/** The calls that post a message to a room. */
const postsOf = (roomId: string) => `**/api/v1/chat/rooms/${roomId}/messages`;

/**
 * Holds the calls of `method` to `url` until `release` runs. A test then sees the page before the
 * answer of the server: a local Worker answers in some milliseconds, faster than an assertion.
 */
async function hold(
	page: Page,
	url: string | ((url: URL) => boolean),
	method: string,
): Promise<{ release: () => void }> {
	let release = () => {};
	const released = new Promise<void>((done) => {
		release = done;
	});
	await page.route(url, async (route) => {
		if (route.request().method() !== method) return route.continue();
		await released;
		return route.continue();
	});
	return { release };
}

test("a send shows at once, and the room stores it one time", async ({ browser }) => {
	const tomasz = await signIn(browser, "tomasz");
	const nadia = await signIn(browser, "nadia");
	const name = unique("Send");
	const roomId = await createRoom(tomasz, name, [nadia]);
	const page = await tomasz.newPage();
	await openRoom(page, roomId);

	const text = unique("hello");
	const answer = await hold(page, postsOf(roomId), "POST");
	await composer(page, name).fill(text);
	await composer(page, name).press("Enter");
	// The row shows, and the box is empty, while the server has not answered.
	await expect(page.locator(".chat-message-pending").filter({ hasText: text })).toHaveCount(1);
	await expect(composer(page, name)).toHaveText("");
	answer.release();
	await expect
		.poll(async () => (await newest(nadia, roomId)).filter((message) => message.text === text).length)
		.toBe(1);
	await expect(page.locator(".chat-message-pending")).toHaveCount(0);
	await expect(rowsWithText(page, text)).toHaveCount(1);
});

// A thread keeps its replies out of the room. The socket brings each reply to the page, and the list
// must leave it out without a gap in the versions of the room.
test("a reply in a thread stays out of the room list of an open page", async ({ browser }) => {
	const tomasz = await signIn(browser, "tomasz");
	const nadia = await signIn(browser, "nadia");
	const roomId = await createRoom(tomasz, unique("Threads"), [nadia]);
	const parent = await post(nadia, roomId, unique("thread start"));
	const page = await tomasz.newPage();
	await openRoom(page, roomId);
	await expect(rowsWithText(page, parent.text)).toHaveCount(1);

	const hidden = unique("reply text");
	await reply(nadia, roomId, parent.id, hidden);
	// A later message of the room comes after the reply on the socket, so the page has the reply event too.
	const later = unique("room text");
	await post(nadia, roomId, later);
	await expect(rowsWithText(page, later)).toHaveCount(1);
	await expect(page.locator(".chat-message").filter({ hasText: hidden })).toHaveCount(0);
	await expect(rowsWithText(page, parent.text)).toHaveCount(1);
});

test("a long thread shows its newest replies after one read, and the older replies come before them", async ({
	browser,
}) => {
	const people = await Promise.all(
		(["tomasz", "nadia", "chidi", "meiling"] as const).map((person) => signIn(browser, person)),
	);
	const [tomasz] = people;
	if (!tomasz) throw new Error("no context");
	const name = unique("Long thread");
	const roomId = await createRoom(tomasz, name, people.slice(1));
	const parent = await post(tomasz, roomId, unique("long thread start"));
	// More replies than one page (50), from the people in turn, inside the rate limit of each.
	const replies = [];
	for (let index = 0; index < 60; index++) {
		replies.push(await reply(people[index % people.length] as BrowserContext, roomId, parent.id, `r${index + 1}`));
	}
	const page = await tomasz.newPage();
	const pageReads: string[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (url.pathname.endsWith(`/messages/${parent.id}/replies`) && !url.searchParams.has("changed_after")) {
			pageReads.push(url.search);
		}
	});
	await openRoom(page, roomId);
	await page
		.locator(".chat-messages .chat-message")
		.filter({ hasText: parent.text })
		.getByRole("button", { name: /60 replies/ })
		.click();
	const panel = page.getByRole("complementary", { name: "Thread" });
	const replyRow = (text: string) =>
		panel.locator(".chat-thread-reply .chat-text").filter({ hasText: new RegExp(`^${text}$`) });
	await expect(replyRow("r60")).toHaveCount(1);
	await expect(replyRow("r10")).toHaveCount(0);
	await expect(panel.locator(".chat-thread-count")).toHaveText("60 replies");
	// One read of a page showed the newest replies.
	expect(pageReads).toHaveLength(1);
	expect(new URL(`http://x${pageReads[0]}`).searchParams.get("newest")).toBe("true");

	// A scroll to the top reads the replies before the first reply that shows: the newest page has r11 to r60.
	// The reply that showed stays at its place.
	await expect(panel.getByRole("button", { name: "Show older replies" })).toBeVisible();
	const offsetOf11 = () =>
		replyRow("r11").evaluate((element) => {
			const body = element.closest(".chat-thread-body") as HTMLElement;
			return Math.round(element.getBoundingClientRect().top - body.getBoundingClientRect().top);
		});
	await panel.locator(".chat-thread-body").evaluate((element) => {
		element.scrollTop = 0;
	});
	const before = await offsetOf11();
	await expect(replyRow("r1")).toHaveCount(1);
	await expect(panel.getByRole("button", { name: "Show older replies" })).toHaveCount(0);
	await expect(panel.locator(".chat-thread-reply")).toHaveCount(60);
	expect(await offsetOf11()).toBe(before);
	expect(pageReads).toHaveLength(2);
	expect(new URL(`http://x${pageReads[1]}`).searchParams.get("before")).toBe(String(replies[10]?.seq));

	// "Copy a link" of a reply gives the link to the reply: the seq of the first message, then the seq of the reply.
	await tomasz.grantPermissions(["clipboard-read", "clipboard-write"]);
	const newestRow = panel
		.locator(".chat-thread-reply")
		.filter({ has: page.locator(".chat-text", { hasText: /^r60$/ }) });
	await newestRow.hover();
	await newestRow.getByRole("button", { name: /Copy a link/ }).click();
	await expect(page.getByText("The link to the message is on the clipboard.")).toBeVisible();
	const copied = await page.evaluate(() => navigator.clipboard.readText());
	expect(new URL(copied).pathname).toBe(`/chat/${roomId}/${parent.seq}/${replies[59]?.seq}`);

	// A link to an older reply opens the room at the first message, and the thread at the reply, which it marks.
	const linked = await tomasz.newPage();
	await linked.goto(`/chat/${roomId}/${parent.seq}/${replies[4]?.seq}`);
	const linkedPanel = linked.getByRole("complementary", { name: "Thread" });
	const marked = linkedPanel.locator(".chat-message-marked");
	await expect(marked).toHaveCount(1);
	await expect(marked.locator(".chat-text")).toHaveText("r5");
	await expect(marked).toBeInViewport();
	await expect(linked.locator(".chat-messages .chat-message-marked")).toContainText(parent.text);
	// The room link of the sidebar keeps the thread open. Back to the link goes to the reply again.
	await linked.getByRole("navigation", { name: "Rooms" }).getByRole("link", { name }).first().click();
	await expect(linked).toHaveURL(new RegExp(`/chat/${roomId}$`));
	await linkedPanel.locator(".chat-thread-body").evaluate((element) => {
		element.scrollTop = element.scrollHeight;
	});
	await expect(marked).not.toBeInViewport();
	await linked.goBack();
	await expect(marked).toBeInViewport();
});

test("a long thread with many new replies reads back to the read marker, and the New line marks the first new reply", async ({
	browser,
}) => {
	const people = await Promise.all(
		(["tomasz", "nadia", "chidi", "meiling"] as const).map((person) => signIn(browser, person)),
	);
	const [tomasz, ...others] = people;
	if (!tomasz) throw new Error("no context");
	const roomId = await createRoom(tomasz, unique("Unread thread"), others);
	// Tomasz starts the thread, so he follows it with nothing read. The 60 replies of the others are new for him.
	const parent = await post(tomasz, roomId, unique("unread thread start"));
	const replies = [];
	for (let index = 0; index < 60; index++) {
		replies.push(await reply(others[index % others.length] as BrowserContext, roomId, parent.id, `u${index + 1}`));
	}
	const page = await tomasz.newPage();
	await openRoom(page, roomId);
	await page
		.locator(".chat-messages .chat-message")
		.filter({ hasText: parent.text })
		.getByRole("button", { name: /60 replies/ })
		.click();
	const panel = page.getByRole("complementary", { name: "Thread" });
	// The first new reply is older than the newest page. The view reads back to it before the marker moves.
	await expect(panel.locator(".chat-thread-reply")).toHaveCount(60);
	await expect(panel.locator(".chat-new")).toHaveCount(1);
	await expect(panel.locator(".chat-new + li .chat-text")).toHaveText("u1");
	await expect.poll(async () => (await threadFollow(tomasz, roomId, parent.id)).last_read_seq).toBe(replies[59]?.seq);
});

test("a thread opens beside the room, shows each new reply, and sends a reply, also to the room", async ({
	browser,
}) => {
	const tomasz = await signIn(browser, "tomasz");
	const nadia = await signIn(browser, "nadia");
	const name = unique("Thread room");
	const roomId = await createRoom(tomasz, name, [nadia]);
	const parent = await post(nadia, roomId, unique("thread start"));
	const first = unique("first reply");
	const firstReply = await reply(nadia, roomId, parent.id, first);
	const page = await tomasz.newPage();
	await openRoom(page, roomId);

	// The summary under the message opens the thread.
	const parentRow = page.locator(".chat-messages .chat-message").filter({ hasText: parent.text });
	await parentRow.getByRole("button", { name: /1 reply/ }).click();
	const panel = page.getByRole("complementary", { name: "Thread" });
	await expect(panel.locator(".chat-thread-reply")).toHaveText([new RegExp(first)]);
	// The reply was new for Tomasz, so the line "New" is before it. The view reads it, so the marker moves.
	await expect(panel.locator(".chat-new")).toHaveText("New");
	const follow = panel.getByRole("button", { name: "Follow", exact: true });
	await expect(follow).toHaveAttribute("aria-pressed", "false");
	await expect.poll(async () => (await threadFollow(tomasz, roomId, parent.id)).last_read_seq).toBe(firstReply.seq);
	// On a wide screen the room makes room for the view, so the actions of a message stay usable.
	await parentRow.hover();
	await parentRow.getByRole("button", { name: /Reply in a thread/ }).click();
	await expect(panel).toBeVisible();

	// A reply of a different member shows at once, in the thread and in the summary.
	const second = unique("second reply");
	const secondReply = await reply(nadia, roomId, parent.id, second);
	await expect(panel.locator(".chat-thread-reply")).toHaveCount(2);
	await expect(parentRow.getByRole("button", { name: /2 replies/ })).toBeVisible();
	// The view is open, so the new reply is read at once.
	await expect.poll(async () => (await threadFollow(tomasz, roomId, parent.id)).last_read_seq).toBe(secondReply.seq);

	// A reply stays in the thread. With the check box, it goes to the room too.
	const box = panel.getByRole("textbox", { name: "Reply in the thread" });
	const own = unique("own reply");
	await box.pressSequentially(own);
	await box.press("Enter");
	await expect(panel.locator(".chat-thread-reply")).toHaveCount(3);
	await expect(page.locator(".chat-messages .chat-message").filter({ hasText: own })).toHaveCount(0);
	// A reply makes its author follow the thread. A click stops the follow.
	const following = panel.getByRole("button", { name: "Following", exact: true });
	await expect(following).toHaveAttribute("aria-pressed", "true");
	await following.click();
	await expect(follow).toHaveAttribute("aria-pressed", "false");
	await expect.poll(async () => (await threadFollow(tomasz, roomId, parent.id)).following).toBe(false);
	const shared = unique("shared reply");
	await box.pressSequentially(shared);
	await panel.getByRole("checkbox", { name: `Also send to ${name}` }).check();
	await box.press("Enter");
	const sharedRow = page.locator(".chat-messages .chat-message").filter({ hasText: shared });
	await expect(sharedRow).toHaveCount(1);
	// The note of the shared reply shows the start of its thread: the text of the first message.
	await expect(sharedRow.getByRole("button", { name: "Replied in a thread" })).toContainText(parent.text);

	// Escape keeps a typed reply. With an empty box, it closes the view, and the focus goes back to the opener.
	await box.pressSequentially("not yet");
	await box.press("Escape");
	await expect(panel).toBeVisible();
	await box.press("Control+a");
	await box.press("Delete");
	await box.press("Escape");
	await expect(panel).toHaveCount(0);
	// The last opener was the action "Reply in a thread" of the message.
	await expect(parentRow.getByRole("button", { name: /Reply in a thread/ })).toBeFocused();
	// The note of the shared reply opens its thread again.
	await sharedRow.getByRole("button", { name: "Replied in a thread" }).click();
	await expect(page.getByRole("complementary", { name: "Thread" }).locator(".chat-thread-reply")).toHaveCount(4);
	await page.getByRole("button", { name: "Close the thread" }).click();
	await expect(page.getByRole("complementary", { name: "Thread" })).toHaveCount(0);

	// On a narrow screen the view takes the width, and the room under it is hidden. After the close, the
	// room shows again and the focus goes back to the opener.
	await page.setViewportSize({ width: 600, height: 800 });
	const note = sharedRow.getByRole("button", { name: "Replied in a thread" });
	await note.focus();
	await note.press("Enter");
	const narrowPanel = page.getByRole("complementary", { name: "Thread" });
	await expect(narrowPanel.locator(".chat-thread-reply")).toHaveCount(4);
	await expect(page.locator(".chat-messages")).toBeHidden();
	await narrowPanel.getByRole("textbox", { name: "Reply in the thread" }).press("Escape");
	await expect(narrowPanel).toHaveCount(0);
	await expect(note).toBeFocused();

	// A delete of the first message of the thread shows at once. The note then does not show its text,
	// also before the answer of the server.
	await expect(note).toContainText(parent.text);
	const deleteAnswer = await hold(page, "**/api/v1/chat/rooms/*/messages/*", "DELETE");
	// The note of the shared reply has the text of the first message too, so the first row is the first message.
	await parentRow.first().hover();
	await parentRow
		.first()
		.getByRole("button", { name: /Delete the message/ })
		.click();
	await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
	await expect(note).toHaveText("Replied in a thread");
	expect((await newest(tomasz, roomId)).find((entry) => entry.id === parent.id)?.deleted).toBe(false);
	deleteAnswer.release();
});

test("a reply in the view of a thread can change, get a reaction and be deleted, and each open view shows it", async ({
	browser,
}) => {
	const tomasz = await signIn(browser, "tomasz");
	const nadia = await signIn(browser, "nadia");
	const roomId = await createRoom(tomasz, unique("Reply actions room"), [nadia]);
	const parent = await post(tomasz, roomId, unique("thread with actions"));
	const own = unique("own reply");
	const theirs = unique("their reply");
	await reply(tomasz, roomId, parent.id, own);
	await reply(nadia, roomId, parent.id, theirs);
	const openThread = async (context: typeof tomasz) => {
		const page = await context.newPage();
		await openRoom(page, roomId);
		await page
			.locator(".chat-messages .chat-message")
			.filter({ hasText: parent.text })
			.getByRole("button", { name: /2 replies/ })
			.click();
		const panel = page.getByRole("complementary", { name: "Thread" });
		await expect(panel.locator(".chat-thread-reply")).toHaveCount(2);
		return { page, panel };
	};
	const mine = await openThread(tomasz);
	// The other person opens the thread from the Threads view: it follows the thread, because it replied.
	const otherPage = await nadia.newPage();
	await otherPage.goto("/chat/threads");
	await otherPage.getByRole("button").filter({ hasText: parent.text }).click();
	const other = { page: otherPage, panel: otherPage.getByRole("complementary", { name: "Thread" }) };
	await expect(other.panel.locator(".chat-thread-reply")).toHaveCount(2);

	// The author changes its reply in the view. The other view shows the new text.
	const ownRow = mine.panel.locator(".chat-thread-reply").filter({ hasText: own });
	await ownRow.hover();
	await ownRow.getByRole("button", { name: /Change your message/ }).click();
	const editBox = mine.page.getByRole("textbox", { name: "New text of the message" });
	const changed = unique("changed reply");
	await editorReady(editBox);
	await editBox.fill(changed);
	await mine.panel.getByRole("button", { name: "Save" }).click();
	await expect(mine.panel.locator(".chat-thread-reply").filter({ hasText: changed })).toHaveCount(1);
	await expect(other.panel.locator(".chat-thread-reply").filter({ hasText: changed })).toHaveCount(1);
	// A reply of a different person has no change button.
	const theirRow = mine.panel.locator(".chat-thread-reply").filter({ hasText: theirs });
	await theirRow.hover();
	await expect(theirRow.getByRole("button", { name: /Change your message/ })).toHaveCount(0);

	// A quick reaction to the reply of a different person shows in each view.
	await theirRow.getByRole("button", { name: "React with thumbs up" }).click();
	await expect(theirRow.getByRole("button", { name: "thumbs up: 1 reaction, with yours" })).toBeVisible();
	await expect(
		other.panel
			.locator(".chat-thread-reply")
			.filter({ hasText: theirs })
			.getByRole("button", { name: /^thumbs up: 1 reaction/ }),
	).toBeVisible();

	// Escape in the confirmation closes the confirmation only, not the thread.
	const changedRow = mine.panel.locator(".chat-thread-reply").filter({ hasText: changed });
	await changedRow.hover();
	await changedRow.getByRole("button", { name: /Delete the message/ }).click();
	await expect(mine.page.getByRole("dialog")).toBeVisible();
	await mine.page.keyboard.press("Escape");
	await expect(mine.page.getByRole("dialog")).toHaveCount(0);
	await expect(mine.panel).toBeVisible();
	// The author deletes its reply, after a confirmation. Each view shows the reply as deleted.
	await changedRow.hover();
	await changedRow.getByRole("button", { name: /Delete the message/ }).click();
	await mine.page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
	await expect(mine.panel.locator(".chat-thread-reply").filter({ hasText: "This message was deleted." })).toHaveCount(
		1,
	);
	await expect(other.panel.locator(".chat-thread-reply").filter({ hasText: "This message was deleted." })).toHaveCount(
		1,
	);
});

test("the Threads view lists the followed threads with their new replies, and a thread read there loses its count", async ({
	browser,
}) => {
	const tomasz = await signIn(browser, "tomasz");
	const nadia = await signIn(browser, "nadia");
	const name = unique("Followed room");
	const roomId = await createRoom(tomasz, name, [nadia]);
	const parent = await post(tomasz, roomId, unique("thread to follow"));
	const answer = unique("answer");
	// A reply makes the author of the first message follow the thread, and the reply is new for it.
	await reply(nadia, roomId, parent.id, answer);
	const page = await tomasz.newPage();
	await page.goto("/chat");
	// The view also reads the list after each event of the socket and each read of the room list, so a read can
	// come at any time. Each read of the list fails until "Try again" shows, and waits during the click. So no
	// read can remove the button before the click. (The count of the sidebar has a filter, so it does not fail.)
	let phase: "fail" | "hold" | "pass" = "fail";
	const held: Route[] = [];
	await page.route(
		(url) => url.pathname === "/api/v1/chat/threads" && !url.searchParams.has("filter"),
		(route) => {
			if (phase === "fail") return route.abort();
			if (phase === "hold") return void held.push(route);
			return route.fallback();
		},
	);
	// The sidebar links to the view. Other tests can add threads, so the test reads the card of its own thread.
	// A room of a different test can have a name that starts with "Threads", so the link is found by its address.
	await page.getByRole("navigation", { name: "Rooms" }).locator('a[href="/chat/threads"]').click();
	await expect(page).toHaveURL(/\/chat\/threads$/);
	// A list that does not load offers to try again.
	const tryAgain = page.getByRole("button", { name: "Try again" });
	await expect(tryAgain).toBeVisible();
	phase = "hold";
	await tryAgain.click();
	phase = "pass";
	for (const route of held.splice(0)) await route.fallback();
	const card = page.getByRole("button").filter({ hasText: parent.text });
	await expect(card).toContainText(name);
	await expect(card).toContainText("1 new reply");

	// The card opens the thread beside the list. The view reads the reply, so the card loses its count.
	await card.click();
	const panel = page.getByRole("complementary", { name: "Thread" });
	await expect(panel.locator(".chat-thread-reply")).toHaveText([new RegExp(answer)]);
	await expect(card).not.toContainText("new repl");

	// With the thread closed, a new reply shows on the card at once, from the events socket.
	await panel.getByRole("button", { name: "Close the thread" }).click();
	await expect(card).toBeFocused();
	await reply(nadia, roomId, parent.id, unique("later answer"));
	await expect(card).toContainText("1 new reply");
});

test("a send whose answers get lost shows one time, with no Not sent row", async ({ browser }) => {
	const tomasz = await signIn(browser, "tomasz");
	const name = unique("Lost");
	const roomId = await createRoom(tomasz, name);
	const page = await tomasz.newPage();
	await openRoom(page, roomId);
	// The server stores the message, and each answer of the send is lost.
	await page.route(postsOf(roomId), async (route) => {
		if (route.request().method() !== "POST") return route.continue();
		await route.fetch();
		return route.abort("connectionreset");
	});

	const text = unique("lost answers");
	await composer(page, name).fill(text);
	await composer(page, name).press("Enter");
	// The outbox tries three more times, about 7 seconds. The room has the message with the key of the
	// send, so the send settles to that message, and its record leaves the store of the browser.
	await expect.poll(() => waitingRecords(page), { timeout: 20_000 }).toEqual([]);
	await expect(page.locator(".chat-message-pending, .chat-send-failed")).toHaveCount(0);
	await expect(rowsWithText(page, text)).toHaveCount(1);
	const stored = (await newest(tomasz, roomId)).filter((message) => message.text === text);
	expect(stored).toHaveLength(1);
	expect(stored[0]?.idempotency_key).not.toBeNull();
});

test("a send that fails shows Not sent, and Try again sends it one time", async ({ browser }) => {
	const tomasz = await signIn(browser, "tomasz");
	const name = unique("Offline");
	const roomId = await createRoom(tomasz, name);
	const page = await tomasz.newPage();
	await openRoom(page, roomId);

	await tomasz.setOffline(true);
	const text = unique("while offline");
	await composer(page, name).fill(text);
	await composer(page, name).press("Enter");
	const failed = page.locator(".chat-send-failed");
	await expect(failed).toBeVisible({ timeout: 20_000 });
	await expect(failed).toContainText("Not sent");

	await tomasz.setOffline(false);
	await failed.getByRole("button", { name: "Try again" }).click();
	await expect(failed).toHaveCount(0, { timeout: 10_000 });
	await expect
		.poll(async () => (await newest(tomasz, roomId)).filter((message) => message.text === text).length)
		.toBe(1);
	await expect(rowsWithText(page, text)).toHaveCount(1);
});

test("a message that waits stays after a reload, and goes out one time", async ({ browser }) => {
	const tomasz = await signIn(browser, "tomasz");
	const name = unique("Reload");
	const roomId = await createRoom(tomasz, name);
	const page = await tomasz.newPage();
	await openRoom(page, roomId);
	// The send never gets to the server before the reload.
	await page.route(postsOf(roomId), (route) => (route.request().method() === "POST" ? undefined : route.continue()));

	const text = unique("reload during a send");
	await composer(page, name).fill(text);
	await composer(page, name).press("Enter");
	await expect(page.locator(".chat-message-pending")).toHaveCount(1);
	await page.unrouteAll({ behavior: "ignoreErrors" });
	await page.reload();

	await expect
		.poll(async () => (await newest(tomasz, roomId)).filter((message) => message.text === text).length)
		.toBe(1);
	await expect.poll(() => waitingRecords(page)).toEqual([]);
	await expect(rowsWithText(page, text)).toHaveCount(1);
	await expect(page.locator(".chat-message-pending, .chat-send-failed")).toHaveCount(0);
});

test("a change and a delete show at once, and come back after a refusal, and an owner reads the earlier versions", async ({
	browser,
}) => {
	const tomasz = await signIn(browser, "tomasz");
	const nadia = await signIn(browser, "nadia");
	const chidi = await signIn(browser, "chidi");
	const name = unique("Edits");
	const roomId = await createRoom(tomasz, name, [nadia, chidi]);
	const first = unique("edit me");
	const message = await post(tomasz, roomId, first);
	const page = await tomasz.newPage();
	await openRoom(page, roomId);
	const row = page.locator(".chat-message").filter({ hasText: first });

	// A refused change: the edit box opens again with the new text, so the person does not write it
	// again, and the room keeps the old text.
	await page.route("**/api/v1/chat/rooms/*/messages/*/edit", (route) => route.abort());
	await row.hover();
	await row.getByRole("button", { name: /Change your message/ }).click();
	const editBox = page.getByRole("textbox", { name: "New text of the message" });
	await editorReady(editBox);
	await editBox.fill("refused text");
	await page.getByRole("button", { name: "Save" }).click();
	await expect(editBox).toHaveText("refused text");
	expect((await newest(tomasz, roomId)).find((entry) => entry.id === message.id)?.text).toBe(first);

	// The change goes through: the new text shows at once, with the edited mark.
	await page.unrouteAll({ behavior: "ignoreErrors" });
	const editAnswer = await hold(page, "**/api/v1/chat/rooms/*/messages/*/edit", "POST");
	await editBox.fill("changed text");
	await page.getByRole("button", { name: "Save" }).click();
	const changed = page.locator(".chat-message").filter({ hasText: "changed text" });
	await expect(changed.locator(".chat-edited")).toBeVisible();
	expect((await newest(tomasz, roomId)).find((entry) => entry.id === message.id)?.text).toBe(first);
	editAnswer.release();
	await expect
		.poll(async () => (await newest(tomasz, roomId)).find((entry) => entry.id === message.id)?.text)
		.toBe("changed text");
	// Chidi is a member of the organization, so the edited mark is text. Nadia owns the organization, so
	// her mark opens the earlier versions.
	const memberPage = await chidi.newPage();
	await openRoom(memberPage, roomId);
	const memberRow = memberPage.locator(".chat-message").filter({ hasText: "changed text" });
	await expect(memberRow.locator(".chat-edited")).toBeVisible();
	await expect(memberRow.getByRole("button", { name: /Edited/ })).toHaveCount(0);
	const ownerPage = await nadia.newPage();
	await openRoom(ownerPage, roomId);
	await ownerPage
		.locator(".chat-message")
		.filter({ hasText: "changed text" })
		.getByRole("button", { name: "Edited. Show the earlier versions" })
		.click();
	const history = ownerPage.getByRole("dialog", { name: "Earlier versions" });
	await expect(history.locator(".chat-edit-version .chat-text")).toHaveText([first, "changed text"]);
	await history.getByRole("button", { name: "Close" }).click();
	await expect(history).toHaveCount(0);

	// A refused delete: the message shows again.
	await page.route("**/api/v1/chat/rooms/*/messages/*", (route) =>
		route.request().method() === "DELETE" ? route.abort() : route.continue(),
	);
	await changed.hover();
	await changed.getByRole("button", { name: /Delete the message/ }).click();
	await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
	// The text has the edited mark after it, so the test finds the row by a part of its text.
	await expect(changed).toHaveCount(1);

	// The delete goes through: the message shows as deleted at once.
	await page.unrouteAll({ behavior: "ignoreErrors" });
	const deleteAnswer = await hold(page, "**/api/v1/chat/rooms/*/messages/*", "DELETE");
	await changed.hover();
	await changed.getByRole("button", { name: /Delete the message/ }).click();
	await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
	await expect(changed).toHaveCount(0);
	expect((await newest(tomasz, roomId)).find((entry) => entry.id === message.id)?.deleted).toBe(false);
	deleteAnswer.release();
	await expect
		.poll(async () => (await newest(tomasz, roomId)).find((entry) => entry.id === message.id)?.deleted)
		.toBe(true);
});

test("a page of older messages comes before the list, and the list stays at the same message", async ({ browser }) => {
	const people = await Promise.all(
		(["tomasz", "nadia", "chidi", "meiling"] as const).map((person) => signIn(browser, person)),
	);
	const [tomasz] = people;
	if (!tomasz) throw new Error("no context");
	const name = unique("Older");
	const roomId = await createRoom(tomasz, name, people.slice(1));
	await fill(people, roomId, 70);
	const page = await tomasz.newPage();
	await openRoom(page, roomId);
	await expect(rowsWithText(page, "m70")).toHaveCount(1);
	await expect(rowsWithText(page, "m20")).toHaveCount(0);

	const list = page.locator(".chat-scroll");
	await list.evaluate((element) => {
		element.scrollTop = 0;
	});
	const offsetOf = (text: string) =>
		page.evaluate((needle) => {
			const scroll = document.querySelector(".chat-scroll") as HTMLElement;
			const row = [...document.querySelectorAll<HTMLElement>(".chat-message")].find(
				(element) => element.querySelector(".chat-text")?.textContent === needle,
			);
			return row ? Math.round(row.getBoundingClientRect().top - scroll.getBoundingClientRect().top) : null;
		}, text);
	const before = await offsetOf("m21");
	await page.getByRole("button", { name: "Show older messages" }).click();
	await expect(rowsWithText(page, "m1")).toHaveCount(1);
	await expect(page.getByRole("button", { name: "Show older messages" })).toHaveCount(0);
	expect(await offsetOf("m21")).toBe(before);
});

test("the New messages line marks the first new message, and the button goes to the newest one", async ({
	browser,
}) => {
	const tomasz = await signIn(browser, "tomasz");
	const nadia = await signIn(browser, "nadia");
	const chidi = await signIn(browser, "chidi");
	const name = unique("Unread");
	const roomId = await createRoom(tomasz, name, [nadia, chidi]);
	await fill([nadia, chidi], roomId, 40);
	const page = await tomasz.newPage();
	await openRoom(page, roomId);

	// Each message came after the person joined, so the line is before the first one.
	const line = page.locator(".chat-new");
	await expect(line).toHaveCount(1);
	const firstAfterLine = await page.evaluate(() => {
		let next = document.querySelector(".chat-new")?.nextElementSibling;
		while (next && !next.classList.contains("chat-message")) next = next.nextElementSibling;
		return next?.querySelector(".chat-text")?.textContent ?? null;
	});
	expect(firstAfterLine).toBe("m1");

	// The person reads older messages. A new message comes: the button tells of it.
	await page.locator(".chat-scroll").evaluate((element) => {
		element.scrollTop = 0;
	});
	const jump = page.locator(".chat-jump");
	await expect(jump).toBeVisible();
	await post(nadia, roomId, "late message");
	await expect(jump).toContainText("1 new message");
	await jump.click();
	await expect(jump).toHaveCount(0);
	await expect(rowsWithText(page, "late message")).toBeInViewport();
});

test("the draft of a room stays after a change of room and a reload, and a sign-out removes it", async ({
	browser,
}) => {
	const tomasz = await signIn(browser, "tomasz");
	const first = unique("Draft one");
	const second = unique("Draft two");
	const firstId = await createRoom(tomasz, first);
	const secondId = await createRoom(tomasz, second);
	const page = await tomasz.newPage();
	await openRoom(page, firstId);

	await composer(page, first).fill("a draft that stays");
	await page.getByRole("link", { name: second }).first().click();
	await expect(composer(page, second)).toHaveText("");
	await page.getByRole("link", { name: first }).first().click();
	await expect(composer(page, first)).toHaveText("a draft that stays");
	await page.reload();
	await expect(composer(page, first)).toHaveText("a draft that stays");

	// A send removes the draft.
	await openRoom(page, secondId);
	await composer(page, second).fill("a draft to send");
	await composer(page, second).press("Enter");
	await expect(composer(page, second)).toHaveText("");
	await page.reload();
	await expect(composer(page, second)).toHaveText("");

	// A sign-out removes each draft from the browser.
	await page.evaluate(() => fetch("/auth/sign-out", { method: "POST" }));
	await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible({ timeout: 15_000 });
	const drafts = await page.evaluate(() =>
		Object.keys(localStorage).filter((key) => key.startsWith("soldock:chat-drafts:")),
	);
	expect(drafts).toEqual([]);
});

test("the draft of a reply stays after a close of the thread and a reload, apart from the draft of the room", async ({
	browser,
}) => {
	const tomasz = await signIn(browser, "tomasz");
	const name = unique("Thread draft");
	const roomId = await createRoom(tomasz, name);
	const parent = await post(tomasz, roomId, unique("thread with a draft"));
	await reply(tomasz, roomId, parent.id, unique("first reply"));
	const page = await tomasz.newPage();
	await openRoom(page, roomId);
	const panel = page.getByRole("complementary", { name: "Thread" });
	const box = panel.getByRole("textbox", { name: "Reply in the thread" });
	const openThread = () =>
		page
			.locator(".chat-messages .chat-message")
			.filter({ hasText: parent.text })
			.getByRole("button", { name: /\d+ repl/ })
			.click();

	await openThread();
	await box.fill("a reply that stays");
	await panel.getByRole("button", { name: "Close the thread" }).click();
	await expect(panel).toHaveCount(0);
	// The box of the room does not get the draft of the thread.
	await expect(composer(page, name)).toHaveText("");
	await openThread();
	await expect(box).toHaveText("a reply that stays");
	await page.reload();
	await openThread();
	await expect(box).toHaveText("a reply that stays");

	// A send removes the draft.
	await box.press("Enter");
	await expect(panel.locator(".chat-thread-reply")).toHaveCount(2);
	await expect(box).toHaveText("");
	await page.reload();
	await openThread();
	await expect(panel.locator(".chat-thread-reply")).toHaveCount(2);
	await expect(box).toHaveText("");

	// A send that ends after a close of its view does not remove the newer draft of a view that opened later.
	const send = await hold(page, postsOf(roomId), "POST");
	await box.fill("a reply in flight");
	await box.press("Enter");
	await panel.getByRole("button", { name: "Close the thread" }).click();
	await openThread();
	await editorReady(box);
	await box.fill("a newer draft");
	send.release();
	await expect(panel.locator(".chat-thread-reply")).toHaveCount(3);
	await panel.getByRole("button", { name: "Close the thread" }).click();
	await openThread();
	await expect(box).toHaveText("a newer draft");
});

test("a room that opens again shows its last list before the answer of the server", async ({ browser }) => {
	const tomasz = await signIn(browser, "tomasz");
	const name = unique("Cache");
	const other = unique("Other");
	const roomId = await createRoom(tomasz, name);
	await createRoom(tomasz, other);
	await post(tomasz, roomId, "a message in the cache");
	const page = await tomasz.newPage();
	await openRoom(page, roomId);
	await expect(rowsWithText(page, "a message in the cache")).toHaveCount(1);
	await page.getByRole("link", { name: other }).first().click();
	await expect(composer(page, other)).toBeVisible();

	// Each read of the room is slow now.
	await page.route(`**/api/v1/chat/rooms/${roomId}*`, async (route) => {
		if (route.request().method() === "GET") await new Promise((done) => setTimeout(done, 3000));
		return route.continue();
	});
	await page.getByRole("link", { name }).first().click();
	await expect(rowsWithText(page, "a message in the cache")).toHaveCount(1, { timeout: 1500 });
	await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a link to one message opens the room at that message and marks it", async ({ browser }) => {
	const people = await Promise.all(
		(["tomasz", "nadia", "chidi", "meiling"] as const).map((person) => signIn(browser, person)),
	);
	const [tomasz] = people;
	if (!tomasz) throw new Error("no context");
	const name = unique("Link");
	const roomId = await createRoom(tomasz, name, people.slice(1));
	await fill(people, roomId, 70);
	const page = await tomasz.newPage();

	await page.goto(`/chat/${roomId}/5`);
	const marked = page.locator(".chat-message-marked");
	await expect(marked).toHaveCount(1);
	await expect(marked.locator(".chat-text")).toHaveText("m5");
	await expect(marked).toBeInViewport();
	// The list is at older messages now. The button goes to the newest messages.
	await page.locator(".chat-jump").click();
	await expect(rowsWithText(page, "m70")).toBeInViewport();
});

// Layer 3 (jaredwray/soldock#72): the sidebar follows the events socket of the person, without a poll.
test("the sidebar count of a room that is not open goes up, shows a mention, and clears without a poll of the list", async ({
	browser,
}) => {
	const tomasz = await signIn(browser, "tomasz");
	const nadia = await signIn(browser, "nadia");
	const open = unique("Open");
	const busy = unique("Busy");
	const openId = await createRoom(tomasz, open, [nadia]);
	const busyId = await createRoom(tomasz, busy, [nadia]);
	const page = await nadia.newPage();
	// The events socket is live after its hello. The test counts the reads of the list after that.
	const live = page
		.waitForEvent("websocket", (socket) => socket.url().endsWith("/ws/events"))
		.then((socket) => socket.waitForEvent("framereceived", (frame) => String(frame.payload).includes('"hello"')));
	await openRoom(page, openId);
	await live;
	let reads = 0;
	page.on("request", (request) => {
		if (request.method() === "GET" && new URL(request.url()).pathname === "/api/v1/chat/rooms") reads += 1;
	});
	// The hello asks for the list one time. Wait for that read, then count from zero.
	await expect(page.getByRole("link", { name: busy })).toBeVisible();
	reads = 0;

	await post(tomasz, busyId, "One");
	await post(tomasz, busyId, "Two");
	const link = page.getByRole("link", { name: busy });
	await expect(link.locator(".chat-nav-count")).toContainText("2");
	await expect(link).toContainText("2 unread messages");

	// A mention of the person gives the badge of a mention: "@" and the count of mentions.
	await post(tomasz, busyId, "@nadia can you look?");
	await expect(link.locator(".chat-nav-mention")).toContainText("@1");
	await expect(link).toContainText("1 mention of you, 3 unread messages");

	// A different device of the same person reads the room. The count goes away on this page.
	await markRead(nadia, busyId);
	await expect(link.locator(".chat-nav-count")).toHaveCount(0);
	expect(reads).toBe(0);
});

// Layer 8 (jaredwray/soldock#77): stars. No other test uses Ingrid, so her Starred part has only this room.
test("a star moves a room to Starred, a second page of the person gets it without a poll, and Remove star moves it back", async ({
	browser,
}) => {
	const ingrid = await signIn(browser, "ingrid");
	const name = unique("Favorite");
	const roomId = await createRoom(ingrid, name);
	const page = await ingrid.newPage();
	const other = await ingrid.newPage();
	const live = other
		.waitForEvent("websocket", (socket) => socket.url().endsWith("/ws/events"))
		.then((socket) => socket.waitForEvent("framereceived", (frame) => String(frame.payload).includes('"hello"')));
	await other.goto("/chat");
	await live;
	await expect(other.getByRole("list", { name: "Rooms" }).getByRole("link", { name })).toBeVisible();
	let reads = 0;
	other.on("request", (request) => {
		if (request.method() === "GET" && new URL(request.url()).pathname === "/api/v1/chat/rooms") reads += 1;
	});
	await openRoom(page, roomId);
	// The reads of the list of this page answer late. A click while a read runs must not get lost.
	const lateList = await hold(page, (url) => url.pathname === "/api/v1/chat/rooms", "GET");

	await page.getByRole("button", { name: "Star", exact: true }).click();
	await expect(page.getByRole("button", { name: "Remove star" })).toHaveAttribute("aria-pressed", "true");
	for (const shown of [page, other]) {
		await expect(shown.getByRole("list", { name: "Starred" }).getByRole("link", { name })).toBeVisible();
		await expect(shown.getByRole("list", { name: "Rooms" }).getByRole("link", { name })).toHaveCount(0);
	}
	// The second page got the star from the events socket, not from a read of the list.
	expect(reads).toBe(0);

	await page.getByRole("button", { name: "Remove star" }).click();
	await expect(page.getByRole("button", { name: "Star", exact: true })).toHaveAttribute("aria-pressed", "false");
	lateList.release();
	for (const shown of [page, other]) {
		await expect(shown.getByRole("list", { name: "Rooms" }).getByRole("link", { name })).toBeVisible();
		await expect(shown.getByRole("heading", { name: "Starred" })).toHaveCount(0);
	}
});

// Layer 4 (jaredwray/soldock#73): reactions.
test("the quick reactions add and remove a reaction, and the next room puts the emoji that the person uses most first", async ({
	browser,
}) => {
	const tomasz = await signIn(browser, "tomasz");
	const nadia = await signIn(browser, "nadia");
	const name = unique("Quick");
	const roomId = await createRoom(tomasz, name, [nadia]);
	await post(tomasz, roomId, "first message");
	await post(tomasz, roomId, "second message");
	const page = await nadia.newPage();
	await openRoom(page, roomId);
	const quick = (row: ReturnType<typeof page.locator>) =>
		row.locator(".chat-quick-reaction").evaluateAll((buttons) => buttons.map((button) => button.textContent));

	// A person without reactions gets the default emoji. A click adds the reaction, and a second click removes it.
	const first = page.locator(".chat-message").filter({ hasText: "first message" });
	await first.hover();
	expect(await quick(first)).toEqual(["👍", "❤️", "😂"]);
	const thumbs = first.getByRole("button", { name: "React with thumbs up" });
	// A second click while the call runs does nothing: one call, and one use of the emoji.
	const reactionCalls: string[] = [];
	page.on("request", (request) => {
		if (request.method() === "POST" && request.url().endsWith("/reactions")) reactionCalls.push(request.url());
	});
	const answer = await hold(page, "**/api/v1/chat/rooms/*/messages/*/reactions", "POST");
	await thumbs.click();
	await thumbs.click();
	answer.release();
	await expect(first.getByRole("button", { name: "thumbs up: 1 reaction, with yours" })).toBeVisible();
	expect(reactionCalls).toHaveLength(1);
	await expect(thumbs).toHaveAttribute("aria-pressed", "true");
	await thumbs.click();
	await expect(first.getByRole("button", { name: /^thumbs up:/ })).toHaveCount(0);
	await expect(thumbs).toHaveAttribute("aria-pressed", "false");

	// Two reactions with 🎉 from the list. The buttons of this room stay as they are.
	for (const row of [first, page.locator(".chat-message").filter({ hasText: "second message" })]) {
		await row.hover();
		await row.getByRole("button", { name: /^Add a reaction/ }).click();
		await page.getByRole("searchbox", { name: "Find an emoji" }).fill("party");
		await page.getByRole("searchbox", { name: "Find an emoji" }).press("Enter");
		await expect(row.getByRole("button", { name: "party popper: 1 reaction, with yours" })).toBeVisible();
	}
	expect(await quick(first)).toEqual(["👍", "❤️", "😂"]);

	// The next room: 🎉 (two uses) comes first, then 👍 (one use), then a default emoji.
	await page.reload();
	await expect(page.locator(".chat-composer")).toBeVisible();
	await first.hover();
	expect(await quick(first)).toEqual(["🎉", "👍", "❤️"]);
});

// A touch screen keeps the hover on the button of the last tap. The bar must still show if a tap added
// the reaction or removed it: the reaction under a long message can be out of view.
test("on a touch screen, a tap on a quick reaction shows the change in the bar", async ({ browser }) => {
	const tomasz = await signIn(browser, "tomasz");
	const { defaultBrowserType: _, ...phone } = devices["iPhone 13"];
	const nadia = await signIn(browser, "nadia", phone);
	const roomId = await createRoom(tomasz, unique("Touch"), [nadia]);
	await post(tomasz, roomId, "a message to react to on a phone");
	const page = await nadia.newPage();
	await openRoom(page, roomId);
	const row = page.locator(".chat-message").filter({ hasText: "a message to react to on a phone" });
	// A tap on the message gives the focus to its row, and the bar shows.
	await row.locator(".chat-text").tap();
	const thumbs = row.getByRole("button", { name: "React with thumbs up" });
	const heart = row.getByRole("button", { name: "React with red heart" });
	const look = (button: typeof thumbs) =>
		button.evaluate((element) => {
			const style = getComputedStyle(element);
			return `${style.backgroundColor} ${style.boxShadow}`;
		});

	// Safari on a phone keeps the hover on the button after the tap. Chromium does not always do that, so the
	// pointer goes to the button.
	await thumbs.tap();
	await thumbs.hover();
	await expect(row.getByRole("button", { name: "thumbs up: 1 reaction, with yours" })).toBeVisible();
	const pressed = await look(thumbs);
	await thumbs.tap();
	await thumbs.hover();
	await expect(row.getByRole("button", { name: /^thumbs up:/ })).toHaveCount(0);
	// After the second tap, the button looks as a button that the person did not tap, not as a pressed one.
	expect(await look(thumbs)).not.toBe(pressed);
	expect(await look(thumbs)).toBe(await look(heart));
});

// The socket of the room can bring a reaction before the answer of its call. A click that removes it then
// must not get lost.
test("a click that removes a reaction before the answer of its add came removes it", async ({ browser }) => {
	const tomasz = await signIn(browser, "tomasz");
	const nadia = await signIn(browser, "nadia");
	const roomId = await createRoom(tomasz, unique("Toggle"), [nadia]);
	await post(tomasz, roomId, "a message to react to");
	const page = await nadia.newPage();
	await openRoom(page, roomId);
	const row = page.locator(".chat-message").filter({ hasText: "a message to react to" });
	// The room takes the add at once. Only its answer waits, so the socket shows the reaction first.
	let releaseAnswer = () => {};
	const answerHeld = new Promise<void>((done) => {
		releaseAnswer = done;
	});
	await page.route("**/api/v1/chat/rooms/*/messages/*/reactions", async (route) => {
		if (route.request().method() !== "POST") return route.continue();
		const response = await route.fetch();
		await answerHeld;
		await route.fulfill({ response });
	});
	await row.hover();
	const thumbs = row.getByRole("button", { name: "React with thumbs up" });
	await thumbs.click();
	await expect(thumbs).toHaveAttribute("aria-pressed", "true");
	await thumbs.click();
	releaseAnswer();
	await expect(row.getByRole("button", { name: /^thumbs up:/ })).toHaveCount(0);
	await expect(thumbs).toHaveAttribute("aria-pressed", "false");
});

test("a reaction from the picker shows on the message, a reaction of a different person arrives live, and a click removes it", async ({
	browser,
}) => {
	const tomasz = await signIn(browser, "tomasz");
	const nadia = await signIn(browser, "nadia");
	const name = unique("React");
	const roomId = await createRoom(tomasz, name, [nadia]);
	// Earlier messages put the message at the end of a full scroll area, where a list that opens
	// downward is cut off.
	await fill([tomasz, nadia], roomId, 14);
	const message = await post(tomasz, roomId, "We ship on Friday.");
	const page = await nadia.newPage();
	await openRoom(page, roomId);

	const row = page.locator(".chat-message").filter({ hasText: "We ship on Friday." });
	await row.hover();
	await row.getByRole("button", { name: /^Add a reaction/ }).click();
	await page.getByRole("searchbox", { name: "Find an emoji" }).fill("party");
	await page.getByRole("searchbox", { name: "Find an emoji" }).press("Enter");
	const party = row.getByRole("button", { name: "party popper: 1 reaction, with yours" });
	await expect(party).toHaveAttribute("aria-pressed", "true");
	const opener = row.getByRole("button", { name: /^Add a reaction/ });
	// After a pick, the focus is on the button that opened the list again.
	await expect(opener).toBeFocused();

	// The message is the newest one, at the end of the list. The emoji of the list must show, not be
	// cut off by the end of the scroll area, and a click takes one.
	await opener.click();
	const picker = page.getByRole("dialog", { name: "Add a reaction" });
	await expect(picker).toBeInViewport({ ratio: 1 });
	const thumbs = picker.getByRole("button", { name: "thumbs up" });
	await thumbs.click();
	await expect(row.getByRole("button", { name: "thumbs up: 1 reaction, with yours" })).toBeVisible();

	// The button closes the list it opened. Escape closes it too, and gives the focus back.
	await opener.click();
	await expect(page.getByRole("dialog", { name: "Add a reaction" })).toBeVisible();
	await opener.click();
	await expect(page.getByRole("dialog", { name: "Add a reaction" })).toHaveCount(0);
	await opener.click();
	await page.keyboard.press("Escape");
	await expect(page.getByRole("dialog", { name: "Add a reaction" })).toHaveCount(0);
	await expect(opener).toBeFocused();

	// The reaction of a different person comes through the socket of the room.
	await react(tomasz, roomId, message.id, "🎉");
	await expect(row.getByRole("button", { name: "party popper: 2 reactions, with yours" })).toBeVisible();

	await row.getByRole("button", { name: "party popper: 2 reactions, with yours" }).click();
	await expect(row.getByRole("button", { name: "party popper: 1 reaction" })).toHaveAttribute("aria-pressed", "false");
	const stored = (await newest(nadia, roomId)).find((one) => one.id === message.id) as unknown as {
		reactions: { emoji: string; count: number }[];
	};
	// The oldest reaction that stays is the 👍 of Nadia, so it comes first.
	expect(stored.reactions).toEqual([
		expect.objectContaining({ emoji: "👍", count: 1 }),
		expect.objectContaining({ emoji: "🎉", count: 1 }),
	]);
});

// Layer 4 (jaredwray/soldock#73): rich text.
test("a message shows its formats, shows HTML as text, and the box makes formats that an edit keeps", async ({
	browser,
}) => {
	const tomasz = await signIn(browser, "tomasz");
	const nadia = await signIn(browser, "nadia");
	const name = unique("Format");
	const roomId = await createRoom(tomasz, name, [nadia]);
	await postMarkdown(
		tomasz,
		roomId,
		"Ship **today**, *carefully*, with `make ship`.\n\n- [notes](https://example.com/notes)\n- ~~old plan~~\n\n> quoted",
	);
	await post(tomasz, roomId, "<script>alert(1)</script> <b>not bold</b>");
	const page = await nadia.newPage();
	await openRoom(page, roomId);

	const formatted = page.locator(".chat-message").filter({ hasText: "Ship today" });
	await expect(formatted.locator(".chat-text strong")).toHaveText("today");
	await expect(formatted.locator("em")).toHaveText("carefully");
	await expect(formatted.locator("code")).toHaveText("make ship");
	await expect(formatted.locator("s")).toHaveText("old plan");
	await expect(formatted.locator("blockquote")).toHaveText("quoted");
	const link = formatted.getByRole("link", { name: "notes" });
	await expect(link).toHaveAttribute("href", "https://example.com/notes");
	await expect(link).toHaveAttribute("rel", "noopener noreferrer nofollow");
	// Plain text is text: no element comes from it.
	const raw = page.locator(".chat-message").filter({ hasText: "not bold" });
	await expect(raw.locator(".chat-text")).toContainText("<script>alert(1)</script> <b>not bold</b>");
	await expect(raw.locator(".chat-text b, .chat-text script")).toHaveCount(0);

	// Shift+Enter makes a new line in the box, and the message keeps it as a line break.
	await composer(page, name).fill("line one");
	await composer(page, name).press("Shift+Enter");
	await composer(page, name).pressSequentially("line two");
	await composer(page, name).press("Enter");
	const lines = page.locator(".chat-message").filter({ hasText: "line one" });
	await expect(lines.locator(".chat-text br")).toHaveCount(1);
	await expect(lines.locator(".chat-text")).toHaveText("line oneline two");

	// Markdown shortcuts work while the person types: **that** becomes bold.
	const box = composer(page, name);
	await box.pressSequentially("I can do **that**");
	await expect(box.locator("strong")).toHaveText("that");
	await box.press("Enter");
	const mine = page.locator(".chat-message").filter({ hasText: "I can do that" });
	await expect(mine.locator(".chat-text strong")).toHaveText("that");

	// An edit opens with the formats of the message, not with Markdown. The toolbar changes the formats.
	await mine.hover();
	await mine.getByRole("button", { name: /^Change your message/ }).click();
	const editBox = page.getByRole("textbox", { name: "New text of the message" });
	await expect(editBox).toHaveText("I can do that");
	await expect(editBox.locator("strong")).toHaveText("that");
	await editorReady(editBox);
	await editBox.press("End");
	const tools = page.locator(".chat-edit").getByRole("toolbar", { name: "Formatting" });
	await expect(tools.getByRole("button", { name: "Bold" })).toHaveAttribute("aria-pressed", "true");
	await tools.getByRole("button", { name: "Bold" }).click();
	await editBox.pressSequentially(" ");
	await tools.getByRole("button", { name: "Italic" }).click();
	await editBox.pressSequentially("now");
	await page.getByRole("button", { name: "Save" }).click();
	const edited = page.locator(".chat-message").filter({ hasText: "I can do that now" });
	await expect(edited.locator(".chat-text em")).toHaveText("now");
	await expect(edited.locator(".chat-text strong")).toHaveText("that");
});

test("the box takes an emoji from its list, and turns a full code into its emoji", async ({ browser }) => {
	const tomasz = await signIn(browser, "tomasz");
	const name = unique("Emoji");
	const roomId = await createRoom(tomasz, name);
	const page = await tomasz.newPage();
	await openRoom(page, roomId);
	const box = composer(page, name);

	// ":" and two characters open the list. The arrow keys move in it, and Enter takes an emoji without a send.
	await box.pressSequentially("ship it :par");
	const list = page.getByRole("listbox", { name: "Emoji" });
	await expect(list.getByRole("option").first()).toHaveAccessibleName("party popper");
	// A screen reader hears the number of emoji in the list.
	const count = await list.getByRole("option").count();
	await expect(page.getByRole("status").filter({ hasText: "Use the arrow keys" })).toHaveText(
		new RegExp(`^${count} emoji\\.`),
	);
	await box.press("ArrowDown");
	await expect(list.getByRole("option").nth(1)).toHaveAttribute("aria-selected", "true");
	await box.press("ArrowUp");
	await box.press("Enter");
	await expect(list).toHaveCount(0);
	await expect(box).toHaveText(/^ship it 🎉\s$/);

	// A full code becomes its emoji. A time keeps its ":".
	await box.pressSequentially(":+1: at 10:30");
	await expect(list).toHaveCount(0);
	await expect(box).toHaveText("ship it 🎉 👍 at 10:30");
	await box.press("Enter");
	await expect(page.locator(".chat-message .chat-text").filter({ hasText: "ship it 🎉 👍 at 10:30" })).toBeVisible();
});

test("the box makes lists, quotes and code blocks with Markdown shortcuts, and takes a mention from its list", async ({
	browser,
}) => {
	const tomasz = await signIn(browser, "tomasz");
	const nadia = await signIn(browser, "nadia");
	const name = unique("Box");
	const roomId = await createRoom(tomasz, name, [nadia]);
	const page = await nadia.newPage();
	await openRoom(page, roomId);
	const box = composer(page, name);

	// "- " makes a list. Shift+Enter makes the next item, and Enter sends.
	await box.pressSequentially("- first");
	await box.press("Shift+Enter");
	await box.pressSequentially("second");
	await expect(box.locator("ul li")).toHaveCount(2);
	await box.press("Enter");
	const list = page.locator(".chat-message").filter({ hasText: "first" });
	await expect(list.locator(".chat-text ul li")).toHaveText(["first", "second"]);
	await expect(box).toHaveText("");

	// "> " makes a quote. "```" makes a code block, which keeps its lines.
	await box.pressSequentially("> quoted words");
	await box.press("Enter");
	await expect(page.locator(".chat-message blockquote").filter({ hasText: "quoted words" })).toBeVisible();
	await box.pressSequentially("```");
	await expect(box.locator("pre")).toHaveCount(1);
	await box.pressSequentially("make a");
	await box.press("Shift+Enter");
	await box.pressSequentially("make b");
	await box.press("Enter");
	await expect(page.locator(".chat-message pre").filter({ hasText: "make a" })).toHaveText("make a\nmake b");

	// A mark in a word stays text: 2*3*4 is not italic.
	await box.pressSequentially("2*3*4 = 24");
	await expect(box.locator("em")).toHaveCount(0);

	// A paste of HTML keeps only the formats of a message: no script, no image, no unsafe link.
	await box.press("Control+a");
	await box.press("Delete");
	await box.evaluate((element) => {
		const data = new DataTransfer();
		data.setData(
			"text/html",
			'<p><b>bold</b> <a href="javascript:alert(1)">bad</a> <a href="https://example.com/ok">ok</a>' +
				'<img src="x" onerror="window.pasted = 1"><script>window.pasted = 2</script></p>',
		);
		data.setData("text/plain", "bold bad ok");
		element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
	});
	await expect(box.locator("strong")).toHaveText("bold");
	await expect(box.locator("a")).toHaveCount(1);
	await expect(box.locator("a")).toHaveAttribute("href", "https://example.com/ok");
	await expect(box.locator("img, script")).toHaveCount(0);
	expect(await page.evaluate(() => (window as { pasted?: number }).pasted)).toBeUndefined();

	// "@" opens the list of people. Enter takes a suggestion, and does not send.
	// A typed name asks the server for one bounded page (jaredwray/soldock#131), not the whole directory.
	const searches: URLSearchParams[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (url.pathname === "/api/v1/directory/principals" && url.searchParams.has("query"))
			searches.push(url.searchParams);
	});
	await box.press("Control+a");
	await box.press("Delete");
	// While the list of a typed name loads, Enter waits: it does not send the half mention, and it takes the
	// best suggestion when the list comes.
	const search = await hold(
		page,
		(url) => url.pathname === "/api/v1/directory/principals" && url.searchParams.has("query"),
		"GET",
	);
	// A name that matches no member of the room shows that the list loads.
	await box.pressSequentially("@chi");
	await expect.poll(() => searches.length).toBeGreaterThan(0);
	await expect(page.getByText("Looking for people…")).toBeVisible();
	await box.press("Control+a");
	await box.press("Delete");
	// A member shows at once, from the members of the room. The Enter still waits for the answer of the server.
	await box.pressSequentially("thanks @tom");
	await expect(page.getByRole("option", { name: /Tomasz/ })).toBeVisible();
	await box.press("Enter");
	await expect(box).toHaveText("thanks @tom");
	search.release();
	await expect(page.getByRole("listbox", { name: "People and agents to mention" })).toHaveCount(0);
	await expect(box).toHaveText(/^thanks @tomasz\s$/);
	expect(
		searches.some(
			(one) =>
				one.get("query")?.startsWith("t") &&
				one.get("active_only") === "true" &&
				one.get("order") === "match" &&
				one.get("limit") === "100",
		),
	).toBe(true);
	await box.pressSequentially("for the review");
	await box.press("Enter");

	// Ctrl+Enter sends, also while the list is open.
	await box.pressSequentially("ping @to");
	await expect(page.getByRole("option", { name: /Tomasz/ })).toBeVisible();
	await box.press("Control+Enter");
	await expect(page.locator(".chat-message").filter({ hasText: "ping @to" })).toBeVisible();
	await expect(box).toHaveText("");
	const thanks = page.locator(".chat-message").filter({ hasText: "thanks @tomasz for the review" });
	await expect(thanks.getByRole("link", { name: "@tomasz" })).toBeVisible();
	// The box sent a mention node: the room stores the id of the principal. The row shows before the room
	// stores the message, so wait for the stored message.
	const storedThanks = async () =>
		(await newest(nadia, roomId)).find((one) => one.text === "thanks @tomasz for the review");
	await expect.poll(async () => (await storedThanks())?.mentions.length).toBe(1);
	const stored = await storedThanks();

	// A full handle that the person typed, and did not take from the list, is a mention too. The box shows
	// it as a mention, and the room makes a mention node of it.
	await box.pressSequentially("typed @tomasz and done");
	await expect(box.locator(".chat-mention")).toHaveText("@tomasz");
	await box.press("Enter");
	await expect
		.poll(async () => (await newest(nadia, roomId)).find((one) => one.text === "typed @tomasz and done")?.mentions)
		.toEqual(stored?.mentions);

	// "@he" offers the group @here after the people. The box sends a group node, which mentions each member.
	await box.pressSequentially("standup @he");
	await page.getByRole("option", { name: /^@here/ }).click();
	await expect(box).toHaveText(/^standup @here\s$/);
	await box.press("Enter");
	await expect(page.locator(".chat-message .chat-mention").filter({ hasText: "@here" })).toBeVisible();
	// The row shows before the room stores the message, so wait for the stored message.
	await expect
		.poll(async () => (await newest(nadia, roomId)).find((one) => one.text.startsWith("standup"))?.group_mentions)
		.toEqual(["here"]);

	// A paste keeps a mention of the app as a node. A mention chip with a wrong id is no node.
	const tomaszId = stored?.mentions[0] as string;
	await box.evaluate((element, id) => {
		const data = new DataTransfer();
		data.setData(
			"text/html",
			`<p>cc <span data-mention-id="${id}">@tomasz</span> and <span data-mention-id="prn_bad">@x</span></p>`,
		);
		data.setData("text/plain", "cc @tomasz and @x");
		element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
	}, tomaszId);
	await expect(box.locator(".chat-mention")).toHaveCount(1);
	// The caret is after "@x", so the list of people is open. Ctrl+Enter sends all the same.
	await box.press("Control+Enter");
	await expect
		.poll(async () => (await newest(nadia, roomId)).find((one) => one.text === "cc @tomasz and @x")?.mentions)
		.toEqual([tomaszId]);

	// In the edit box, Escape closes the list of a mention first, and then the edit box.
	await thanks.hover();
	await thanks.getByRole("button", { name: /^Change your message/ }).click();
	const editBox = page.getByRole("textbox", { name: "New text of the message" });
	await editorReady(editBox);
	await editBox.press("End");
	await editBox.pressSequentially(" @to");
	const people = page.getByRole("listbox", { name: "People and agents to mention" });
	await expect(people).toBeVisible();
	await editBox.press("Escape");
	await expect(people).toHaveCount(0);
	await expect(editBox).toBeVisible();
	await editBox.press("Escape");
	await expect(editBox).toHaveCount(0);
});

// In an organization of thousands, a read of each principal for a mention link or for the "@" list is a
// slow read on each view (jaredwray/soldock#131). The page asks for the people that it shows.
test("a mention links to a profile, and the @ list puts the members first, without a read of the directory", async ({
	browser,
}) => {
	const tomasz = await signIn(browser, "tomasz");
	const nadia = await signIn(browser, "nadia");
	const name = unique("People");
	const roomId = await createRoom(tomasz, name, [nadia]);
	// Chidi is not a member. Each principal can see a public room, so the room makes a mention of him.
	await postMarkdown(tomasz, roomId, "ask @chidi about the plan");
	const page = await nadia.newPage();
	const lists: URLSearchParams[] = [];
	const lookups: { ids: string[]; handles: string[] }[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (url.pathname === "/api/v1/directory/principals" && request.method() === "GET") lists.push(url.searchParams);
		if (url.pathname === "/api/v1/directory/lookup") {
			const entries = (name: string) => url.searchParams.get(name)?.split(",") ?? [];
			lookups.push({ ids: entries("ids"), handles: entries("handles") });
		}
	});
	await openRoom(page, roomId);

	// The mention is a link to the profile of its principal, which the page read by its id.
	const mention = page.locator(".chat-message").getByRole("link", { name: "@chidi" });
	await expect(mention).toBeVisible();
	const chidiId = (await newest(nadia, roomId))[0]?.mentions[0] as string;
	expect(lookups.some((lookup) => lookup.ids.includes(chidiId))).toBe(true);
	await mention.click();
	// The profile is a page of the workspace: it has the rail, and not the navigation of Chat.
	await expect(page).toHaveURL(new RegExp(`/people/${chidiId}$`));
	await expect(page.getByRole("heading", { name: /Chidi/ })).toBeVisible();
	await expect(page.locator(".profile-handle")).toHaveText("@chidi");
	await expect(page.getByRole("button", { name: "Send a direct message" })).toBeVisible();
	await expect(page.getByRole("navigation", { name: "Products" })).toBeVisible();
	await expect(page.getByRole("navigation", { name: "Rooms" })).toHaveCount(0);

	// "@" alone shows the members of the room first, then people who are not members, from one page of the list.
	await page.goBack();
	const box = composer(page, name);
	await expect(box).toBeVisible();
	await box.pressSequentially("@");
	const options = page.getByRole("option");
	await expect(options.first()).toContainText("Tomasz");
	await expect(options.first()).not.toContainText("Not in this room");
	await expect(options.filter({ hasText: "Not in this room" }).first()).toBeVisible();
	const alone = lists.filter((list) => !list.has("query") && !list.has("sponsor_id"));
	expect(alone.map((list) => [list.get("active_only"), list.get("limit")])).toEqual([["true", "100"]]);

	// A plain Enter at once after "@" waits for the list. It takes the first member, and sends no message.
	await box.press("Control+a");
	await box.press("Delete");
	const page2 = await hold(
		page,
		(url) => url.pathname === "/api/v1/directory/principals" && !url.searchParams.has("query"),
		"GET",
	);
	await box.pressSequentially("@");
	await box.press("Enter");
	await expect(box).toHaveText("@");
	page2.release();
	await expect(box).toHaveText(/^@tomasz\s$/);
	await expect(rowsWithText(page, "@")).toHaveCount(0);
	expect((await newest(nadia, roomId)).map((message) => message.text)).toEqual(["ask @chidi about the plan"]);

	// No call reads the directory: each call of the list has one page of 100 principals at most, and each
	// lookup has the ids and the handles of the page.
	for (const list of lists) {
		expect(Number(list.get("limit")), list.toString()).toBeLessThanOrEqual(100);
		expect(list.has("cursor"), list.toString()).toBe(false);
	}
	for (const lookup of lookups) {
		expect(lookup.ids.length).toBeLessThanOrEqual(100);
		expect(lookup.handles.length).toBeLessThanOrEqual(100);
	}
});

// The sponsor of an agent is a second read. A profile that shows nothing when only that read fails hides
// an agent that the page has.
test("the profile of an agent shows when the read of its sponsor fails", async ({ browser }) => {
	const nadia = await signIn(browser, "nadia");
	const found = await nadia.request.get("/api/v1/directory/principals?query=triage%40example.com");
	const { principals } = (await found.json()) as {
		principals: { id: string; display_name: string; sponsor_id: string | null }[];
	};
	const agent = principals[0];
	if (!agent?.sponsor_id) throw new Error("The seed data has no agent with a sponsor.");
	const page = await nadia.newPage();
	await page.route(
		(url) => url.pathname === "/api/v1/directory/lookup" && url.searchParams.get("ids") === agent.sponsor_id,
		(route) => route.abort(),
	);
	await page.goto(`/people/${agent.id}`);
	await expect(page.getByRole("heading", { name: agent.display_name })).toBeVisible();
	await expect(page.getByText("The sponsor did not load.")).toBeVisible();
});

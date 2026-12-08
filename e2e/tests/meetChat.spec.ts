import { type Browser, expect, type Page, test } from "@playwright/test";
import { editorReady, unique } from "../support/chat.ts";
import { createMeeting, launchMediaBrowser, mediaContext, signInMedia } from "../support/meet.ts";

// The in-call messages of a meeting. A member opens the chat of the call: the first open makes a private chat room
// with the members in the call. A different member sees a dot on the chat button and reads the message. The room
// is a normal chat room, so it shows in Chat with the same messages. An admitted guest reads and sends plain text,
// but sees only the messages from its admission on. The host can let only the host send.

// Each test runs two browsers with synthetic media and the stand-in SFU at once.
test.describe.configure({ timeout: 120_000 });

let hostBrowser: Browser;
let memberBrowser: Browser;

test.beforeAll(async () => {
	hostBrowser = await launchMediaBrowser();
	memberBrowser = await launchMediaBrowser();
});

test.afterAll(async () => {
	await hostBrowser?.close();
	await memberBrowser?.close();
});

function panelOf(page: Page) {
	return page.getByRole("complementary", { name: "In-call messages" });
}

async function send(page: Page, text: string): Promise<void> {
	const box = panelOf(page).getByRole("textbox", { name: "Send a message to everyone" });
	await box.pressSequentially(text);
	await box.press("Enter");
}

test("members and an admitted guest send in-call messages, and the host can turn off sending", async () => {
	const nadia = await signInMedia(hostBrowser, "nadia");
	const tomasz = await signInMedia(memberBrowser, "tomasz");
	const title = unique("Planning");
	const meeting = await createMeeting(nadia, title);

	const host = await nadia.newPage();
	await host.goto(`/meet/${meeting.code}`);
	await host.getByRole("button", { name: "Start the meeting" }).click();
	await expect(host.getByRole("button", { name: "Leave call" })).toBeVisible();
	const member = await tomasz.newPage();
	await member.goto(`/meet/${meeting.code}`);
	await member.getByRole("button", { name: "Join now" }).click();
	await expect(member.getByRole("button", { name: "Leave call" })).toBeVisible();

	// The host opens the chat first: that makes the room with both members, and sends the first message.
	await host.getByRole("button", { name: "Open in-call messages" }).click();
	await expect(panelOf(host)).toBeVisible();
	await send(host, "Agenda is in the doc");
	await expect(panelOf(host).getByRole("log")).toContainText("Agenda is in the doc");

	// The member sees that a message came, opens the panel and reads it.
	await expect(member.getByRole("button", { name: "Open in-call messages (1 new)" })).toBeVisible();
	await member.getByRole("button", { name: /^Open in-call messages/ }).click();
	await expect(panelOf(member).getByRole("log")).toContainText("Agenda is in the doc");
	await expect(member.getByRole("button", { name: "Close in-call messages" }).first()).toBeVisible();

	// The reply reaches the host live.
	await send(member, "Thanks, reading it now");
	await expect(panelOf(host).getByRole("log")).toContainText("Thanks, reading it now");

	// The host changes an own message in the panel, and the member sees the new text.
	const ownRow = panelOf(host).getByRole("listitem").filter({ hasText: "Agenda is in the doc" });
	await ownRow.hover();
	await ownRow.getByRole("button", { name: /Change your message/ }).click();
	const editBox = panelOf(host).getByRole("textbox", { name: "New text of the message" });
	await editorReady(editBox);
	await editBox.fill("Agenda is in the shared doc");
	await panelOf(host).getByRole("button", { name: "Save" }).click();
	await expect(panelOf(member).getByRole("log")).toContainText("Agenda is in the shared doc");

	// The room is a private chat room in Chat, with the same messages.
	const link = panelOf(member).getByRole("link", { name: "Open in Chat" });
	const roomPath = (await link.getAttribute("href")) as string;
	expect(roomPath).toMatch(/^\/chat\/rm_/);
	const chat = await tomasz.newPage();
	await chat.goto(roomPath);
	// The room is in the list. The pane can still say Loading. Two media browsers make wrangler slow.
	await expect(chat.getByRole("heading", { name: `Meeting: ${title}` })).toBeVisible({ timeout: 30_000 });
	await expect(chat.getByRole("log")).toContainText("Agenda is in the shared doc");
	await expect(chat.getByRole("log")).toContainText("Thanks, reading it now");

	// A guest whom the host admits has the in-call messages, but not the messages from before the admission.
	const guestContext = await mediaContext(memberBrowser);
	const guest = await guestContext.newPage();
	await guest.goto(`/meet/${meeting.code}`);
	await guest.getByLabel("Your name").fill("Casey Guest");
	await guest.getByRole("button", { name: "Ask to join" }).click();
	await host.getByRole("button", { name: "Admit Casey Guest" }).click();
	await expect(guest.getByRole("button", { name: "Leave call" })).toBeVisible();
	await guest.getByRole("button", { name: /^Open in-call messages/ }).click();
	await expect(panelOf(guest)).toContainText("You see the messages from the time that the host let you in.");

	// The message of the guest reaches the members with a guest badge, and the reply of a member reaches the guest.
	await send(guest, "Hello from Casey");
	await expect(panelOf(guest).getByRole("log")).toContainText("Hello from Casey");
	const guestRow = panelOf(member).getByRole("listitem").filter({ hasText: "Hello from Casey" });
	await expect(guestRow).toContainText("Casey Guest");
	await expect(guestRow).toContainText("guest");
	await send(member, "Welcome, Casey");
	await expect(panelOf(guest).getByRole("log")).toContainText("Welcome, Casey");
	await expect(panelOf(guest).getByRole("log")).not.toContainText("Agenda is in the shared doc");
	await expect(panelOf(guest).getByRole("log")).not.toContainText("Thanks, reading it now");

	// The host lets only the host send: the box of the guest and the box of the member go away. The rule comes on the
	// meeting socket. Two media browsers make `wrangler dev` slow, so the member gets more time than the default.
	await host.getByRole("checkbox", { name: "Let everyone send messages" }).uncheck();
	await expect(panelOf(guest)).toContainText("The host turned off messages from participants.");
	await expect(panelOf(guest).getByRole("textbox", { name: "Send a message to everyone" })).toHaveCount(0);
	await expect(panelOf(member)).toContainText("You can read this room, but you cannot post in it.", {
		timeout: 30_000,
	});
	await send(host, "Questions at the end, please");
	await expect(panelOf(guest).getByRole("log")).toContainText("Questions at the end, please");
	await guestContext.close();
});

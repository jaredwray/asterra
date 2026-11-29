import { type Browser, type BrowserContext, expect, test } from "@playwright/test";
import { unique } from "../support/chat.ts";
import { expectMediaFlows, launchMediaBrowser, signInMedia } from "../support/meet.ts";
import { BASE_URL } from "../support/server.ts";

// A call in a chat room. A member clicks the call button of the room: the call opens in a new tab, and the room
// shows the message of the call. A different member joins from the message, and the media flows through the
// stand-in SFU. `/meet` in the composer opens the same call, because a room has one open call.

const JSON_HEADERS = { origin: BASE_URL, "content-type": "application/json" };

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

/** A public room of the owner, which each member joined. Returns the id of the room. */
async function createRoom(owner: BrowserContext, name: string, members: BrowserContext[]): Promise<string> {
	const created = await owner.request.post("/api/v1/chat/rooms", {
		headers: JSON_HEADERS,
		data: { kind: "public", name },
	});
	expect(created.ok(), await created.text()).toBe(true);
	const { room } = (await created.json()) as { room: { id: string } };
	for (const member of members) {
		const joined = await member.request.post(`/api/v1/chat/rooms/${room.id}/join`, { headers: JSON_HEADERS, data: {} });
		expect(joined.ok(), await joined.text()).toBe(true);
	}
	return room.id;
}

test("a member starts a call from a room, and a different member joins it from the message of the call", async () => {
	const nadia = await signInMedia(hostBrowser, "nadia");
	const tomasz = await signInMedia(memberBrowser, "tomasz");
	const name = unique("Standup");
	const roomId = await createRoom(nadia, name, [tomasz]);

	const room = await nadia.newPage();
	await room.goto(`/chat/${roomId}`);
	const [hostCall] = await Promise.all([
		nadia.waitForEvent("page"),
		room.getByRole("button", { name: "Start a call" }).click(),
	]);
	await hostCall.waitForURL(/\/meet\/[0-9a-z-]+$/);
	const path = new URL(hostCall.url()).pathname;
	await hostCall.getByRole("button", { name: "Start the meeting" }).click();
	await expect(hostCall.getByRole("button", { name: "Leave call" })).toBeVisible();
	// The room of the host shows the message of the call too.
	await expect(room.getByRole("link", { name: /^Join the call of / })).toHaveAttribute("href", path);

	const memberRoom = await tomasz.newPage();
	await memberRoom.goto(`/chat/${roomId}`);
	const join = memberRoom.getByRole("link", { name: /^Join the call of / });
	await expect(join).toHaveAttribute("href", path);
	const [memberCall] = await Promise.all([tomasz.waitForEvent("page"), join.click()]);
	// A member of the room joins at once: no lobby.
	await memberCall.getByRole("button", { name: "Join now" }).click();
	await expect(memberCall.getByRole("button", { name: "Leave call" })).toBeVisible();
	await expectMediaFlows(hostCall);
	await expectMediaFlows(memberCall);

	// `/meet` opens the open call of the room: no second message and no second call.
	const box = memberRoom.getByRole("textbox", { name: new RegExp(`Message to ${name}`) });
	await box.pressSequentially("/meet");
	await expect(memberRoom.getByRole("list", { name: "Slash commands" })).toContainText("/meet");
	const [again] = await Promise.all([tomasz.waitForEvent("page"), box.press("Enter")]);
	await again.waitForURL(`**${path}`);
	await expect(memberRoom.getByRole("link", { name: /^Join the call of / })).toHaveCount(1);
});

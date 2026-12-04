import { expect, type Page, test } from "@playwright/test";
import { createRoom, signIn, unique } from "../support/chat.ts";

// The default room of the organization. The tests run at the same time against one Worker, and the default room
// is for the whole organization. So each test gives its own answer of `chat.get_default_room` to its page, and no
// test changes the default room of the server.

/** Answers each read of the default room of `page` with `roomId`. */
async function defaultRoomIs(page: Page, roomId: string | null): Promise<void> {
	await page.route("**/api/v1/chat/default-room", (route) => route.fulfill({ json: { room_id: roomId } }));
}

test("the Chat page opens the default room, and shows the page without a room when there is none", async ({
	browser,
}) => {
	const tomasz = await signIn(browser, "tomasz");
	const name = unique("Default room");
	const roomId = await createRoom(tomasz, name);

	const page = await tomasz.newPage();
	await defaultRoomIs(page, roomId);
	await page.goto("/chat");
	await expect(page).toHaveURL(new RegExp(`/chat/${roomId}$`));
	await expect(page.locator(".chat-title")).toHaveText(name);
	// The default room replaces /chat in the history, so the back button does not open /chat again.
	await page.goBack();
	await expect(page).not.toHaveURL(/\/chat$/);

	const other = await tomasz.newPage();
	await defaultRoomIs(other, null);
	await other.goto("/chat");
	await expect(other.getByRole("heading", { name: "Your rooms and direct messages" })).toBeVisible();
	await expect(other).toHaveURL(/\/chat$/);
});

test("the New room dialog asks to make the first public room the default room", async ({ browser }) => {
	const tomasz = await signIn(browser, "tomasz");
	const name = unique("First room");
	const page = await tomasz.newPage();
	await defaultRoomIs(page, null);
	await page.goto("/chat");
	await page.getByRole("button", { name: "New room" }).first().click();
	const dialog = page.getByRole("dialog", { name: "New room" });
	const makeDefault = dialog.getByRole("checkbox", { name: /Make this the default room/ });
	// The organization has no default room, so the check box is on. A private room cannot be the default room.
	await expect(makeDefault).toBeChecked();
	await dialog.getByRole("radio", { name: "Private" }).check();
	await expect(makeDefault).toHaveCount(0);
	await dialog.getByRole("radio", { name: "Public" }).check();
	await expect(makeDefault).toBeChecked();

	// The page sends make_default. The test answers in place of the server, so the default room of the server
	// does not change for the other tests.
	const roomId = await createRoom(tomasz, name);
	const { room } = await (await tomasz.request.get(`/api/v1/chat/rooms/${roomId}`)).json();
	let sent: unknown = null;
	await page.route("**/api/v1/chat/rooms", async (route) => {
		if (route.request().method() !== "POST") return route.fallback();
		sent = route.request().postDataJSON();
		await route.fulfill({ json: { room, default_room: true } });
	});
	await dialog.getByLabel("Room name", { exact: true }).fill(name);
	await dialog.getByRole("button", { name: "Create" }).click();
	await expect(page.getByText(`${name} is now the default room.`)).toBeVisible();
	await expect(page).toHaveURL(new RegExp(`/chat/${roomId}$`));
	expect(sent).toEqual({ kind: "public", name, make_default: true });
});

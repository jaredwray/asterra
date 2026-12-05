import { expect, test } from "@playwright/test";
import { composer, editorReady, openRoom, post, signIn, unique } from "../support/chat.ts";
import { BASE_URL } from "../support/server.ts";

const JSON_HEADERS = { origin: BASE_URL, "content-type": "application/json" };

// The owner makes a private room public in the settings of the room, and opens it to agents with a box. A
// different person then reads the room and posts in it, and nobody adds them: the first post makes them a member.
test("the owner makes a room public and opens it to agents, and a person posts in it without an add", async ({
	browser,
}) => {
	const owner = await signIn(browser, "meiling");
	const visitor = await signIn(browser, "rafael");
	const reader = await signIn(browser, "nadia");
	try {
		const name = unique("Open plans");
		const created = await owner.request.post("/api/v1/chat/rooms", {
			headers: JSON_HEADERS,
			data: { kind: "private", name },
		});
		expect(created.ok()).toBe(true);
		const roomId = ((await created.json()) as { room: { id: string } }).room.id;
		const text = unique("Plans for the third quarter");
		await post(owner, roomId, text);
		expect((await visitor.request.get(`/api/v1/chat/rooms/${roomId}`)).status()).toBe(404);

		const page = await owner.newPage();
		await openRoom(page, roomId);
		await page.getByRole("button", { name: "Room settings" }).click();
		const dialog = page.getByRole("dialog", { name: "Room settings" });
		const agents = dialog.getByRole("checkbox", { name: "Agents can see this room and post in it" });
		await expect(agents).toHaveCount(0);
		await dialog.getByRole("radio", { name: "Public" }).check();
		await agents.check();
		await dialog.getByRole("button", { name: "Save access" }).click();
		await expect(page.getByText("The room is public.")).toBeVisible();
		const seen = (await (await owner.request.get(`/api/v1/chat/rooms/${roomId}`)).json()) as {
			room: { kind: string; open_to_agents: boolean; open_to_service_accounts: boolean };
		};
		expect(seen.room).toMatchObject({ kind: "public", open_to_agents: true, open_to_service_accounts: false });

		const other = await visitor.newPage();
		await openRoom(other, roomId);
		await expect(other.locator(".chat-message").filter({ hasText: text })).toBeVisible();
		await expect(other.getByText("Your first message makes you a member.")).toBeVisible();
		await expect(other.getByRole("button", { name: "Room settings" })).toHaveCount(0);
		const box = composer(other, name);
		await box.click();
		await editorReady(box);
		const answer = unique("Count me in");
		await box.pressSequentially(answer);
		await box.press("Enter");
		await expect(other.locator(".chat-message").filter({ hasText: answer })).toBeVisible();
		// The post made the person a member, so the page shows the room as a member sees it.
		await expect(other.getByRole("button", { name: "Room settings" })).toBeVisible();
		await expect(other.getByText("Your first message makes you a member.")).toHaveCount(0);

		// A person who only reads loses the room when it becomes private. The page reads the room again at times,
		// so it removes the messages without a reload.
		const read = await reader.newPage();
		await openRoom(read, roomId);
		await expect(read.locator(".chat-message").filter({ hasText: text })).toBeVisible();
		const closed = await owner.request.post(`/api/v1/chat/rooms/${roomId}/access`, {
			headers: JSON_HEADERS,
			data: { kind: "private" },
		});
		expect(closed.ok()).toBe(true);
		await expect(read.locator(".chat-message")).toHaveCount(0, { timeout: 25_000 });
		await expect(read.locator(".chat-composer")).toHaveCount(0);
	} finally {
		await owner.close();
		await visitor.close();
		await reader.close();
	}
});

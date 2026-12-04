import { expect, test } from "@playwright/test";
import { createRoom, openRoom, post, react, signIn, unique } from "../support/chat.ts";

test("pins, saved messages, activity feed, and quick switcher work end to end", async ({ browser }) => {
	const nadia = await signIn(browser, "nadia");
	const chidi = await signIn(browser, "chidi");
	try {
		const roomName = unique("Layer8 Core");
		const roomId = await createRoom(nadia, roomName, [chidi]);
		const targetName = unique("Layer8 Target");
		await createRoom(nadia, targetName);

		const text = unique("Quarterly checklist");
		const msg = await post(nadia, roomId, text);
		await react(chidi, roomId, msg.id, "👍");

		const page = await nadia.newPage();
		await openRoom(page, roomId);
		const row = page.locator(".chat-message").filter({ hasText: text });
		await expect(row).toBeVisible();

		// Pin the message and view it in the pins panel.
		await row.hover();
		await row.getByRole("button", { name: "Pin message" }).click();
		await expect(page.getByRole("button", { name: "Pinned messages: 1" })).toBeVisible();
		await page.getByRole("button", { name: "Pinned messages: 1" }).click();
		const pins = page.getByRole("complementary", { name: "Pinned messages" });
		await expect(pins).toContainText(text);
		await pins.getByRole("button", { name: "Close pins" }).click();

		// Save the message and view it on /chat/saved.
		await row.hover();
		const saveReq = page.waitForResponse((res) => res.url().includes("/api/v1/chat/saved") && res.status() === 200);
		await row.getByRole("button", { name: "Bookmark message" }).click();
		await saveReq;
		await page.getByRole("link", { name: "Saved" }).click();
		await expect(page.getByRole("heading", { name: "Saved & Reminders" })).toBeVisible();
		await expect(page.locator(".chat-subview-body")).toContainText(text);

		// The Activity link of Chat opens the Chat filter of the Activity page, with the reaction from Chidi.
		// The rail also has an Activity link, so the test finds the link in the sidebar of Chat.
		const rooms = page.getByRole("navigation", { name: "Rooms" });
		await rooms.getByRole("link", { name: /^Activity/ }).click();
		await expect(page.getByRole("heading", { name: "Activity" })).toBeVisible();
		await expect(page.getByRole("list", { name: "Chat notifications" })).toContainText("reacted");
		// Activity is not part of Chat. The quick switcher is, so the test goes back to Chat.
		await page.getByRole("navigation", { name: "Products" }).getByRole("link", { name: "Chat" }).click();
		await expect(rooms.getByRole("link", { name: /^Activity/ })).toBeVisible();

		// Use the quick switcher (Control+K) to jump to the second room.
		await page.keyboard.press("Control+k");
		const switcher = page.getByRole("dialog", { name: "Jump to room or person" });
		await expect(switcher).toBeVisible();
		await switcher.getByRole("textbox").fill(targetName);
		await switcher.getByRole("option", { name: new RegExp(targetName) }).click();
		await expect(page.getByRole("heading", { name: targetName })).toBeVisible();
	} finally {
		await nadia.close();
		await chidi.close();
	}
});

test("room archive shows read-only notice and admin chat manages rooms and slash commands", async ({ browser }) => {
	const nadia = await signIn(browser, "nadia");
	try {
		const roomName = unique("Layer8 Archive");
		const roomId = await createRoom(nadia, roomName);
		await post(nadia, roomId, "Final status note");

		const page = await nadia.newPage();
		await openRoom(page, roomId);

		// Archive the room from Room settings.
		await page.getByRole("button", { name: "Room settings" }).click();
		const dialog = page.getByRole("dialog", { name: "Room settings" });
		await dialog.getByRole("button", { name: "Archive room" }).click();
		await expect(dialog.getByRole("button", { name: "Unarchive room" })).toBeVisible();
		await dialog.getByRole("button", { name: "Close" }).click();
		await expect(page.locator(".chat-readonly-banner")).toContainText("archived");

		// Open /admin/chat and check archived room filter and slash command creation.
		await page.goto("/admin/chat");
		await expect(page.getByRole("heading", { name: "Chat", exact: true })).toBeVisible();
		const archivedFilter = page.getByRole("button", { name: "Archived", exact: true });
		await archivedFilter.click();
		await expect(archivedFilter).toHaveAttribute("aria-pressed", "true");
		// The list of the filter All stays for a moment after the click, and it also has the room. The checks of
		// the layout below must read the list of the filter Archived, or the list changes between two of them.
		// So wait until no row is without the mark "archived", and then until the room shows.
		const notArchived = page
			.locator(".panel-card", { has: page.getByRole("heading", { name: "Chat rooms" }) })
			.locator(".chat-admin-row")
			.filter({ hasNot: page.locator(".chip", { hasText: /^archived$/ }) });
		await expect(notArchived).toHaveCount(0);
		await expect(page.locator("main")).toContainText(roomName);

		// The full load of Admin does not load chat.css. The buttons of a room and the cards still have space between them.
		const roomRow = page.locator(".chat-admin-row").filter({ hasText: roomName });
		const assign = await roomRow.getByRole("button", { name: "Assign owner" }).boundingBox();
		const unarchive = await roomRow.getByRole("button", { name: "Unarchive" }).boundingBox();
		expect(unarchive && assign && unarchive.x - (assign.x + assign.width)).toBeGreaterThanOrEqual(8);
		const roomsCard = await page
			.locator(".panel-card", { has: page.getByRole("heading", { name: "Chat rooms" }) })
			.boundingBox();
		const cleanupCard = await page
			.locator(".panel-card", { has: page.getByRole("heading", { name: "Deleted principal cleanup" }) })
			.boundingBox();
		expect(cleanupCard && roomsCard && cleanupCard.y - (roomsCard.y + roomsCard.height)).toBeGreaterThanOrEqual(12);

		const cmdName = `ping${Date.now().toString(36).slice(-4)}`;
		await page.getByRole("textbox", { name: "Command name" }).fill(cmdName);
		await page.getByRole("textbox", { name: "Command description" }).fill("Check chat rooms");
		await page.getByRole("textbox", { name: "Target operation" }).fill("chat.list_rooms");
		await page.getByRole("textbox", { name: "Input template JSON" }).fill("{}");
		await page.getByRole("button", { name: "Add command" }).click();
		await expect(page.locator("main")).toContainText(`/${cmdName}`);

		// Run the read slash command in a live room and verify both confirm and result dialogs appear.
		const activeRoomName = unique("Layer8 Slash");
		const activeRoomId = await createRoom(nadia, activeRoomName);
		await openRoom(page, activeRoomId);
		const composer = page.getByRole("textbox", { name: new RegExp(`Message to ${activeRoomName}`) });
		await composer.fill(`/${cmdName}`);
		await composer.press("Enter");
		const confirmDialog = page.getByRole("dialog", { name: `Run /${cmdName}?` });
		await expect(confirmDialog).toBeVisible();
		await confirmDialog.getByRole("button", { name: "Run command" }).click();
		const resultDialog = page.getByRole("dialog", { name: `/${cmdName} result` });
		await expect(resultDialog).toBeVisible();
		await expect(resultDialog).toContainText("chat.list_rooms");
		await resultDialog.getByRole("button", { name: "Done" }).click();
		await expect(resultDialog).toBeHidden();
	} finally {
		await nadia.close();
	}
});

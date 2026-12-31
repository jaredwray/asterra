import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { createAgent, deleteAgents } from "../support/agents.ts";
import { signIn, unique } from "../support/chat.ts";
import { call, createDoc, type DocRef, getDoc, openDoc } from "../support/docs.ts";

// Comments in a doc, with two people in two browsers. The tests of the dock have the access rules and the places, and the
// tests of the web app have each order of the events.

async function share(owner: BrowserContext, doc: DocRef, person: BrowserContext, role: string) {
	const { principal } = await call<{ principal: { id: string } }>(person, "GET", "/api/v1/account");
	await call(owner, "POST", `/api/v1/drive/items/${doc.id}/permissions`, { principal_id: principal.id, role });
}

const panel = (page: Page) => page.getByRole("complementary", { name: "Comments" });
const marked = (page: Page) => page.locator("mark.doc-comment");

/** Selects one word with a double click, as a person does. */
async function selectWord(page: Page, word: string) {
	const box = await page.evaluate((text) => {
		const walker = document.createTreeWalker(document.querySelector(".doc-body") as Node, NodeFilter.SHOW_TEXT);
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			const at = node.textContent?.indexOf(text) ?? -1;
			if (at < 0) continue;
			const range = document.createRange();
			range.setStart(node, at);
			range.setEnd(node, at + text.length);
			const { x, y, width, height } = range.getBoundingClientRect();
			return { x: x + width / 2, y: y + height / 2 };
		}
		throw new Error(`The doc has no text "${text}".`);
	}, word);
	await page.mouse.dblclick(box.x, box.y);
}

test("a commenter mentions the owner, who opens the thread from Activity, types, replies and resolves", async ({
	browser,
}) => {
	const nadia = await signIn(browser, "nadia");
	const chidi = await signIn(browser, "chidi");
	try {
		const name = unique("Budget");
		const doc = await createDoc(nadia, name, "The numbers for March are final.\n\nThe end.");
		await share(nadia, doc, chidi, "commenter");
		const theirs = await chidi.newPage();
		await openDoc(theirs, doc);
		await expect(theirs.locator(".doc-body")).toHaveAttribute("contenteditable", "false");

		// The commenter cannot type in the doc, and can comment on it. The list of the mentions works with the keys.
		await selectWord(theirs, "March");
		await theirs.getByRole("button", { name: "Comment", exact: true }).click();
		const box = panel(theirs).getByRole("textbox", { name: "Your comment" });
		await expect(box).toBeFocused();
		await expect(marked(theirs)).toHaveText("March");
		await theirs.keyboard.type("Is this April? @nad");
		await expect(panel(theirs).getByRole("option", { name: /Nadia/ })).toBeVisible();
		await theirs.keyboard.press("Enter");
		await expect(box).toHaveValue("Is this April? @nadia ");
		await theirs.keyboard.press("ControlOrMeta+Enter");
		const thread = panel(theirs).getByRole("article");
		await expect(thread).toContainText("Is this April? @nadia");

		// The owner gets the mention, and the item opens the thread at its text.
		const mine = await nadia.newPage();
		await mine.goto("/activity");
		await mine.getByRole("button", { name: new RegExp(`mentioned you in a comment on ${name}`) }).click();
		await expect(panel(mine).getByRole("article")).toHaveAttribute("aria-current", "true");
		await expect(marked(mine)).toHaveText("March");

		// The mark stays on its word while the owner types before it.
		await mine.locator(".doc-body > *").first().click();
		// ProseMirror ignores a move to the start of the doc for 200 ms after the focus, because of an error of Chrome.
		await mine.waitForTimeout(300);
		await mine.keyboard.press("Home");
		await mine.keyboard.type("Note: ");
		await expect(theirs.locator(".doc-body")).toContainText(/Note: .*The numbers/);
		await expect(marked(theirs)).toHaveText("March");

		await panel(mine).getByRole("button", { name: "Reply" }).click();
		await mine.keyboard.type("Yes, it is.");
		await panel(mine).getByRole("button", { name: "Reply" }).click();
		await expect(thread).toContainText("Yes, it is.");
		await panel(mine).getByRole("button", { name: "Resolve", exact: true }).click();
		await expect(panel(mine)).toContainText("No open comments");
		await expect(marked(mine)).toHaveCount(0);
		// The page of the other person still shows the thread that they read.
		await expect(thread).toContainText("Resolved by Nadia");

		// A comment is not a part of the doc.
		await expect
			.poll(async () => (await getDoc(nadia, doc.id)).markdown.trim())
			.toBe("Note: The numbers for March are final.\n\nThe end.");

		// A viewer sees no comments, and the open page changes at once.
		await share(nadia, doc, chidi, "viewer");
		await expect(panel(theirs)).toHaveCount(0);
		await expect(theirs.getByRole("button", { name: /^Comments/ })).toHaveCount(0);
	} finally {
		await nadia.close();
		await chidi.close();
	}
});

test("a commenter selects a text and comments on it with only the keyboard", async ({ browser }) => {
	const nadia = await signIn(browser, "nadia");
	const chidi = await signIn(browser, "chidi");
	try {
		const doc = await createDoc(nadia, unique("Launch"), "# Plan\n\nWe launch on 14 May.");
		await share(nadia, doc, chidi, "commenter");
		const page = await chidi.newPage();
		await openDoc(page, doc);
		const text = page.getByRole("textbox", { name: /^Text of/ });
		// The Tab key reaches the text, and the page tells the keys.
		await page.getByRole("button", { name: "Comment", exact: true }).focus();
		await page.keyboard.press("Tab");
		await expect(text).toBeFocused();
		await expect(text).toHaveAccessibleDescription(/arrow keys/);
		await page.keyboard.press("ArrowDown");
		await page.keyboard.press("ArrowDown");
		for (let word = 0; word < 4; word++) await page.keyboard.press("ArrowRight");
		await page.keyboard.press("Shift+ArrowRight");
		await expect(page.getByText("Selected: 14 May.")).toBeAttached();
		await page.keyboard.press("ControlOrMeta+Alt+m");
		await page.keyboard.type("Final?");
		await page.keyboard.press("ControlOrMeta+Enter");
		await expect(panel(page).getByRole("article")).toContainText("Final?");
		await expect(marked(page)).toHaveText("14 May.");
	} finally {
		await nadia.close();
		await chidi.close();
	}
});

test("a commenter suggests a change with the keyboard, and the owner accepts it on a phone while the text changes", async ({
	browser,
}) => {
	const nadia = await signIn(browser, "nadia", { viewport: { width: 360, height: 740 } });
	const chidi = await signIn(browser, "chidi");
	try {
		const name = unique("Launch");
		const doc = await createDoc(nadia, name, "We launch on Monday.\n\nPack the tent.");
		await share(nadia, doc, chidi, "commenter");
		const theirs = await chidi.newPage();
		await openDoc(theirs, doc);
		const suggest = async (word: string, text: string, reason: string) => {
			await selectWord(theirs, word);
			await theirs.keyboard.press("ControlOrMeta+Alt+m");
			const box = panel(theirs).getByRole("region", { name: "New comment" });
			await box.getByRole("button", { name: "Suggest a change" }).click();
			const field = box.getByRole("textbox", { name: "New text" });
			await expect(field).toBeFocused();
			await expect(field).toHaveValue(word);
			// The same text is not a change.
			await expect(box.getByRole("button", { name: "Suggest", exact: true })).toBeDisabled();
			await theirs.keyboard.press("ControlOrMeta+a");
			await theirs.keyboard.type(text);
			if (reason) await box.getByRole("textbox", { name: "Why (optional)" }).fill(reason);
			await theirs.keyboard.press("ControlOrMeta+Enter");
		};
		await suggest("Monday", "Tuesday", "Monday is a holiday.");
		const theirThread = panel(theirs).getByRole("article").first();
		await expect(theirThread).toContainText("Chidi");
		await expect(theirThread.getByRole("button", { name: "Accept" })).toHaveCount(0);
		// The text shows the change, and the doc does not have it.
		await expect(theirs.locator("del.doc-suggestion")).toHaveText("Monday");
		await expect(theirs.locator("ins.doc-suggestion")).toHaveText("Tuesday");
		expect((await getDoc(nadia, doc.id)).markdown).toContain("on Monday.");
		await suggest("tent", "tents", "");
		await expect(panel(theirs).getByRole("article")).toHaveCount(2);

		const mine = await nadia.newPage();
		await mine.goto("/activity");
		await mine
			.getByRole("button", { name: new RegExp(`suggested a change in ${name}`) })
			.last()
			.click();
		const threads = panel(mine).getByRole("article");
		const first = threads.filter({ hasText: "Tuesday" });
		await expect(first).toContainText("Monday is a holiday.");
		// The owner types next to the text, and then accepts the change.
		await mine.keyboard.press("Escape");
		// The start of the line: a click on the marked text opens its thread.
		await mine
			.locator(".doc-body > *")
			.first()
			.click({ position: { x: 5, y: 8 } });
		await mine.waitForTimeout(300);
		await mine.keyboard.press("Home");
		await mine.keyboard.type("Note: ");
		await mine.getByRole("button", { name: /^Comments/ }).click();
		await first.getByRole("button", { name: "Accept" }).click();
		// The name at the cursor of the owner is between the two parts.
		await expect(theirs.locator(".doc-body")).toContainText(/Note: .*We launch on Tuesday\./);
		await expect(mine.locator(".doc-body")).toContainText("Note: We launch on Tuesday.");
		await expect(theirThread).toContainText("tents");
		expect(await mine.evaluate(() => document.documentElement.scrollWidth)).toBe(360);

		// Nobody can accept a suggestion for a text that changed.
		const second = threads.filter({ hasText: "tents" });
		await expect(second.getByRole("button", { name: "Accept" })).toBeEnabled();
		await mine.keyboard.press("Escape");
		// The click opens the panel at the thread, and the keys still go to the text.
		await selectWord(mine, "tent");
		await expect(second).toHaveAttribute("aria-current", "true");
		await mine.keyboard.type("boat");
		await expect(second).toContainText("Somebody changed this text");
		await expect(second.getByRole("button", { name: "Accept" })).toBeDisabled();
		await second.getByRole("button", { name: "Reject" }).click();
		await expect(panel(mine)).toContainText("No open comments");
		await panel(mine)
			.getByRole("button", { name: /^Resolved/ })
			.click();
		await expect(threads.filter({ hasText: "Rejected by Nadia" })).toHaveCount(1);
		await expect(threads.filter({ hasText: "Accepted by Nadia" })).toHaveCount(1);
		await expect
			.poll(async () => (await getDoc(nadia, doc.id)).markdown.trim())
			.toBe("Note: We launch on Tuesday.\n\nPack the boat.");
	} finally {
		await nadia.close();
		await chidi.close();
	}
});

test("a late answer to a cancelled reply keeps the text of the next reply", async ({ browser }) => {
	const nadia = await signIn(browser, "nadia");
	try {
		const doc = await createDoc(nadia, unique("Late"), "Pack the tent.");
		await call(nadia, "POST", `/api/v1/documents/${doc.id}/comments`, { text: "Which one?" });
		const page = await nadia.newPage();
		let answer = () => {};
		const held = new Promise<void>((resolve) => {
			answer = resolve;
		});
		await page.route("**/comments/*/replies", async (route) => {
			await held;
			await route.continue();
		});
		await openDoc(page, doc);
		await page.getByRole("button", { name: /^Comments/ }).click();
		const thread = panel(page).getByRole("article");
		await thread.getByRole("button", { name: "Reply" }).click();
		await page.keyboard.type("The first.");
		await page.keyboard.press("ControlOrMeta+Enter");
		await thread.getByRole("button", { name: "Cancel" }).click();
		await thread.getByRole("button", { name: "Reply" }).click();
		await page.keyboard.type("The second.");
		answer();
		await expect(thread).toContainText("The first.");
		await expect(thread.getByRole("textbox", { name: "Your reply" })).toHaveValue("The second.");
	} finally {
		await nadia.close();
	}
});

test("an editor comments with the keyboard on a phone width, edits the comment and deletes the thread", async ({
	browser,
}) => {
	const nadia = await signIn(browser, "nadia", { viewport: { width: 360, height: 740 } });
	try {
		const doc = await createDoc(nadia, unique("Trip"), "Pack the tent.");
		const page = await nadia.newPage();
		await openDoc(page, doc);
		await page.locator(".doc-body > *").first().click();
		await page.keyboard.press("End");
		await page.keyboard.press("Shift+Home");
		await page.keyboard.press("ControlOrMeta+Alt+m");
		// The panel has the full height now, and the editor does not cover its buttons.
		await panel(page).getByRole("button", { name: "New comment" }).click({ trial: true, timeout: 3000 });
		await page.keyboard.type("Which one?");
		await page.keyboard.press("ControlOrMeta+Enter");
		const thread = panel(page).getByRole("article");
		await expect(thread).toContainText("Which one?");
		await expect(marked(page)).toHaveText("Pack the tent.");
		// No part of the page is wider than the screen.
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);

		await thread.getByRole("button", { name: /^More actions for the comment/ }).click();
		await page.getByRole("menuitem", { name: "Edit" }).click();
		await page.keyboard.type(" The green one?");
		await panel(page).getByRole("button", { name: "Save" }).click();
		await expect(thread).toContainText("Which one? The green one?");
		await expect(thread).toContainText("edited");

		await thread.getByRole("button", { name: "More actions for the thread" }).click();
		await page.getByRole("menuitem", { name: "Delete thread" }).click();
		await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
		await expect(panel(page)).toContainText("No open comments");
		await expect(marked(page)).toHaveCount(0);

		// Escape closes the panel, and the focus goes to its button.
		await page.keyboard.press("Escape");
		await expect(panel(page)).toHaveCount(0);
		await expect(page.getByRole("button", { name: /^Comments/ })).toBeFocused();
	} finally {
		await nadia.close();
	}
});

test("an admin lets agents accept suggestions, and stops one agent", async ({ browser, request }) => {
	const nadia = await signIn(browser, "nadia");
	const agent = await createAgent(nadia, request, unique("Editor bot"));
	try {
		const doc = await createDoc(nadia, unique("Setting"), "One.\n\nTwo.");
		await call(nadia, "POST", `/api/v1/drive/items/${doc.id}/permissions`, { principal_id: agent.id, role: "editor" });
		/** The agent suggests a change and accepts it. */
		const accept = async (find: string) => {
			const threads = `/api/v1/documents/${doc.id}/comments`;
			const created = await agent.post(threads, { space_id: doc.spaceId, find, replace: `${find}!` });
			const { thread } = (await created.json()) as { thread: { id: string } };
			return (await agent.post(`${threads}/${thread.id}/accept`, { space_id: doc.spaceId })).status();
		};
		expect(await accept("One")).toBe(403);
		const page = await nadia.newPage();
		await page.goto("/admin/general");
		const card = page.getByRole("form", { name: "Suggestions" });
		await card.getByRole("checkbox", { name: /Let agents accept suggestions/ }).check();
		await card.getByRole("button", { name: "Save suggestions" }).click();
		await expect(page.getByText("The setting of suggestions is saved.")).toBeVisible();
		expect(await accept("One")).toBe(200);

		await page.goto(`/admin/members/${agent.id}`);
		const part = page.getByRole("region", { name: /^Suggestions of/ });
		await expect(part.getByRole("status")).toContainText("can accept suggestions");
		await part.getByRole("combobox", { name: "Accept suggestions in docs" }).click();
		await page.getByRole("option", { name: "Off" }).click();
		await expect(part.getByRole("status")).toContainText("cannot accept suggestions");
		expect(await accept("Two")).toBe(403);
	} finally {
		await call(nadia, "POST", "/api/v1/documents/comment-settings", { agents_accept: false });
		await deleteAgents(nadia, [agent.id]);
		await nadia.close();
	}
});

import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { signIn, unique } from "../support/chat.ts";
import { call, createDoc, type DocRef, getDoc, openDoc } from "../support/docs.ts";
import { BASE_URL } from "../support/server.ts";

// Two people in one doc, each in a browser of their own. The tests of the dock have the rules of the socket, and the
// tests of the web app have each order of the events.

async function principalId(context: BrowserContext): Promise<string> {
	return (await call<{ principal: { id: string } }>(context, "GET", "/api/v1/account")).principal.id;
}

async function share(owner: BrowserContext, doc: DocRef, person: BrowserContext, role: "viewer" | "editor") {
	await call(owner, "POST", `/api/v1/drive/items/${doc.id}/permissions`, {
		principal_id: await principalId(person),
		role,
	});
}

const block = (page: Page, index: number) => page.locator(".doc-body > *").nth(index);

/** Puts the cursor at the end of a paragraph, with a click as a person does. */
async function cursorAtEnd(page: Page, index: number) {
	await block(page, index).click();
	await page.keyboard.press("End");
}

/** The text of the paragraphs, without the names at the cursors of the others. */
function shownText(page: Page): Promise<string[]> {
	return page.locator(".doc-body > *").evaluateAll((blocks) =>
		blocks.map((one) => {
			const copy = one.cloneNode(true) as HTMLElement;
			for (const cursor of copy.querySelectorAll(".doc-cursor")) cursor.remove();
			return copy.textContent ?? "";
		}),
	);
}

async function savedText(context: BrowserContext, doc: DocRef): Promise<string[]> {
	return (await getDoc(context, doc.id)).markdown.trim().split("\n\n");
}

test("two people type in one doc at the same time, and an agent changes it through the API", async ({ browser }) => {
	const nadia = await signIn(browser, "nadia");
	const chidi = await signIn(browser, "chidi");
	try {
		const doc = await createDoc(nadia, unique("Plan"), "Shared line\n\nFrom Nadia\n\nFrom Chidi\n\nFrom the agent");
		await share(nadia, doc, chidi, "editor");
		const mine = await nadia.newPage();
		const theirs = await chidi.newPage();
		await openDoc(mine, doc);
		await openDoc(theirs, doc);
		await expect(mine.getByRole("list", { name: "Who has this doc open" }).getByRole("listitem")).toHaveCount(1);

		// Different paragraphs, then the same paragraph.
		await cursorAtEnd(mine, 1);
		await cursorAtEnd(theirs, 2);
		await Promise.all([
			mine.keyboard.type(": the first words", { delay: 25 }),
			theirs.keyboard.type(": the other words", { delay: 25 }),
		]);
		await expect(block(mine, 2)).toContainText("From Chidi: the other words");
		await expect(mine.locator(".doc-cursor-name")).toHaveText(/Chidi/);
		await cursorAtEnd(mine, 0);
		await cursorAtEnd(theirs, 0);
		await theirs.keyboard.press("Home");
		await Promise.all([
			mine.keyboard.type(" ends here", { delay: 25 }),
			theirs.keyboard.type("Start of the ", { delay: 25 }),
		]);
		const first = "Start of the Shared line ends here";
		await expect.poll(() => shownText(mine)).toContain(first);

		// A write through the API shows in the open pages, and it does not move the cursor of a person.
		const { revision, content } = await getDoc(nadia, doc.id);
		const changed = structuredClone(content);
		(changed.content as object[])[3] = { type: "paragraph", content: [{ type: "text", text: "Done by the agent" }] };
		await call(nadia, "POST", `/api/v1/docs/${doc.id}`, {
			content: changed,
			base_revision: revision,
			on_conflict: "merge",
		});
		await expect(block(mine, 3)).toHaveText("Done by the agent");
		await mine.keyboard.type("!");

		const all = [`${first}!`, "From Nadia: the first words", "From Chidi: the other words", "Done by the agent"];
		await expect.poll(() => shownText(mine)).toEqual(all);
		await expect.poll(() => shownText(theirs)).toEqual(all);
		await expect.poll(() => savedText(nadia, doc)).toEqual(all);

		// Undo takes back only the text of this person.
		for (let i = 0; i < 20 && (await shownText(theirs))[0]?.startsWith("Start"); i++) {
			await theirs.keyboard.press("ControlOrMeta+z");
		}
		await expect.poll(() => savedText(nadia, doc)).toContain("Shared line ends here!");
	} finally {
		await nadia.close();
		await chidi.close();
	}
});

test("a person with no socket saves two times while a different person types, and the doc has all the changes", async ({
	browser,
}) => {
	const nadia = await signIn(browser, "nadia");
	const chidi = await signIn(browser, "chidi");
	try {
		const doc = await createDoc(nadia, unique("Notes"), "One\n\nTwo");
		await share(nadia, doc, chidi, "editor");
		const mine = await nadia.newPage();
		await mine.routeWebSocket(/\/ws\/documents\//, (socket) => socket.close());
		const theirs = await chidi.newPage();
		await openDoc(mine, doc);
		await openDoc(theirs, doc);
		await expect(mine.getByText("Not connected")).toBeVisible();
		for (const word of [" more", " again"]) {
			await cursorAtEnd(theirs, 1);
			await theirs.keyboard.type(word);
			await expect.poll(async () => (await savedText(nadia, doc))[1]).toContain(word);
			await cursorAtEnd(mine, 0);
			await mine.keyboard.type(word);
			await expect.poll(async () => (await savedText(nadia, doc))[0]).toContain(word);
		}
		const all = ["One more again", "Two more again"];
		expect(await savedText(nadia, doc)).toEqual(all);
		await expect.poll(() => shownText(mine)).toEqual(all);
		await expect.poll(() => shownText(theirs)).toEqual(all);
		await expect(mine.getByText("Saved", { exact: true })).toBeVisible();
	} finally {
		await nadia.close();
		await chidi.close();
	}
});

test("an editor who becomes a viewer keeps the page and cannot type, and a removed person loses the doc", async ({
	browser,
}) => {
	const nadia = await signIn(browser, "nadia");
	const chidi = await signIn(browser, "chidi");
	try {
		const doc = await createDoc(nadia, unique("Draft"), "One");
		await share(nadia, doc, chidi, "editor");
		const page = await chidi.newPage();
		await openDoc(page, doc);
		await cursorAtEnd(page, 0);
		await page.keyboard.type(" word");
		await expect.poll(() => savedText(nadia, doc)).toEqual(["One word"]);

		await share(nadia, doc, chidi, "viewer");
		await expect(page.locator(".doc-body")).toHaveAttribute("contenteditable", "false");
		await expect(block(page, 0)).toHaveText("One word");
		await expect(page.getByText("View only")).toBeVisible();

		const path = `/api/v1/drive/items/${doc.id}/permissions/${await principalId(chidi)}`;
		const removed = await nadia.request.delete(path, { headers: { origin: BASE_URL } });
		expect(removed.ok(), await removed.text()).toBe(true);
		await expect(page.locator(".doc-body")).toHaveCount(0);
		await expect(page.getByText("One word")).toHaveCount(0);
	} finally {
		await nadia.close();
		await chidi.close();
	}
});

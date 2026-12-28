import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { signIn, unique } from "../support/chat.ts";
import { call, createDoc, openDoc } from "../support/docs.ts";
import { BASE_URL } from "../support/server.ts";

// The version history of a doc and a sheet, and its setting. The server makes a version when a change comes 15 minutes
// after the last one. A test cannot wait for that. The first change after a restore from a backup makes one too.

/** Puts a document back as it is, so that its next change makes a version. */
async function restart(owner: BrowserContext, item: { id: string; space_id: string }): Promise<void> {
	const { api_key } = await call<{ api_key: { id: string; secret: string } }>(
		owner,
		"POST",
		"/api/v1/account/api-keys",
		{ label: "e2e versions", scopes: ["backups.read", "backups.restore"] },
	);
	const send = async <T>(path: string, data: unknown): Promise<T> => {
		const response = await fetch(`${BASE_URL}${path}`, {
			method: "POST",
			headers: { authorization: `Bearer ${api_key.secret}`, "content-type": "application/json" },
			body: JSON.stringify(data),
		});
		expect(response.ok, `${path}: ${await response.clone().text()}`).toBe(true);
		return (await response.json()) as T;
	};
	const target = { kind: "document", id: item.id };
	type Record = { t: string; items?: unknown; schema_version?: number };
	const { records } = await send<{ records: Record[] }>("/api/v1/backups/objects/export", target);
	const { restore_id } = await send<{ restore_id: string }>("/api/v1/backups/restores", {
		...target,
		drive_id: item.space_id,
		snapshot_id: "20261204T000000Z",
		schema_version: records.find((record) => record.t === "header")?.schema_version,
		ddl: records.find((record) => record.t === "ddl")?.items,
	});
	const rows = records.filter((record) => record.t !== "header" && record.t !== "ddl");
	const restores = `/api/v1/backups/restores/${restore_id}`;
	await send(`${restores}/rows`, { ...target, seq: 1, records: rows });
	await send(`${restores}/commit`, { ...target, drive_id: item.space_id });
	await call(owner, "POST", `/api/v1/account/api-keys/${api_key.id}/revoke`);
}

const openHistory = async (page: Page) => {
	await page.getByRole("button", { name: "Version history" }).press("Enter");
	const dialog = page.getByRole("dialog", { name: /^Version history of/ });
	await expect(dialog).toBeVisible();
	return dialog;
};

test("an editor reads the older versions of a doc with the keyboard, and the owner deletes one", async ({
	browser,
}) => {
	const context = await signIn(browser, "nadia", { viewport: { width: 360, height: 740 } });
	const page = await context.newPage();
	const doc = await createDoc(context, unique("Plan"), "The first text.");
	const item = { id: doc.id, space_id: doc.spaceId };
	const update = (markdown: string) =>
		call(context, "POST", `/api/v1/docs/${doc.id}`, { space_id: doc.spaceId, markdown });

	await openDoc(page, doc);
	const empty = await openHistory(page);
	await expect(empty.getByText("There are no older versions.")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByRole("button", { name: "Version history" })).toBeFocused();

	await restart(context, item);
	await update("The second text.");
	await restart(context, item);
	await update("The current text.");

	await openDoc(page, doc);
	const dialog = await openHistory(page);
	const list = dialog.getByRole("navigation", { name: "Versions" });
	const versions = list.locator("li").getByRole("button");
	await expect(versions).toHaveCount(2);
	const text = dialog.getByRole("textbox", { name: /^Text of the version/ });
	await expect(text).toHaveText("The second text.");
	await expect(text).toHaveAttribute("contenteditable", "false");
	await versions.nth(0).focus();
	await page.keyboard.press("Tab");
	await expect(versions.nth(1)).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(text).toHaveText("The first text.");
	await expect(versions.nth(1)).toHaveAttribute("aria-current", "true");
	// Nothing is wider than the phone.
	expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

	await dialog.getByRole("button", { name: "Delete version" }).press("Enter");
	const confirm = page.getByRole("dialog", { name: "Delete this version?" });
	await confirm.getByRole("button", { name: "Delete version" }).press("Enter");
	await expect(versions).toHaveCount(1);
	await expect(text).toHaveText("The second text.");
	await page.keyboard.press("Escape");
	await expect(page.locator(".doc-paper")).toContainText("The current text.");
	await context.close();
});

test("a restore shows in each open page, and a person gets back the text that it removed", async ({ browser }) => {
	const nadia = await signIn(browser, "nadia", { viewport: { width: 360, height: 740 } });
	const chidi = await signIn(browser, "chidi", { permissions: ["clipboard-read", "clipboard-write"] });
	const doc = await createDoc(nadia, unique("Plan"), "The old text.");
	const { principal } = await call<{ principal: { id: string } }>(chidi, "GET", "/api/v1/account");
	await call(nadia, "POST", `/api/v1/drive/items/${doc.id}/permissions`, {
		principal_id: principal.id,
		role: "editor",
	});
	await restart(nadia, { id: doc.id, space_id: doc.spaceId });
	await call(nadia, "POST", `/api/v1/docs/${doc.id}`, { space_id: doc.spaceId, markdown: "A very different line" });

	const mine = await nadia.newPage();
	const theirs = await chidi.newPage();
	// The changes of the other person wait, as they do on a slow connection.
	let hold = false;
	const waiting: (() => void)[] = [];
	await theirs.routeWebSocket(/\/ws\/documents\//, (socket) => {
		const server = socket.connectToServer();
		socket.onMessage((message) => {
			if (hold) waiting.push(() => server.send(message));
			else server.send(message);
		});
	});
	await openDoc(mine, doc);
	await openDoc(theirs, doc);
	// The two sockets are open.
	await expect(theirs.getByRole("list", { name: "Who has this doc open" }).getByRole("listitem")).toHaveCount(1);

	const dialog = await openHistory(mine);
	await expect(dialog.getByRole("textbox", { name: /^Text of the version/ })).toHaveText("The old text.");
	hold = true;
	// The place is in the middle of the text that the restore replaces. A click puts the cursor there. The editor can miss
	// Home and an arrow key that come in less than 10 ms, as the keys of a test do.
	const place = await theirs.locator(".doc-body > p").evaluate((paragraph) => {
		const range = document.createRange();
		range.setStart(paragraph.firstChild as Text, "A very ".length);
		const { x, y, height } = range.getBoundingClientRect();
		return { x, y: y + height / 2 };
	});
	await theirs.mouse.click(place.x, place.y);
	await theirs.keyboard.type("with my words ");
	await expect(theirs.locator(".doc-body")).toHaveText("A very with my words different line");
	await dialog.getByRole("button", { name: "Restore version" }).press("Enter");
	const confirm = mine.getByRole("dialog", { name: "Restore this version?" });
	await confirm.getByRole("button", { name: "Restore version" }).press("Enter");

	await expect(dialog).toHaveCount(0);
	await expect(mine.locator(".doc-body")).toHaveText("The old text.");
	await expect(theirs.locator(".doc-body")).toHaveText("The old text.");
	const notice = theirs.getByRole("alert").filter({ hasText: "This text of yours is not in the doc now" });
	await expect(notice).toContainText("with my words");
	await notice.getByRole("button", { name: "Copy text" }).click();
	expect(await theirs.evaluate(() => navigator.clipboard.readText())).toBe("with my words");
	hold = false;
	for (const send of waiting) send();
	await expect(theirs.getByText("Saved", { exact: true })).toBeVisible();
	await notice.getByRole("button", { name: "Close" }).click();
	await expect(notice).toHaveCount(0);

	// The content from just before the restore is the newest version.
	const again = await openHistory(mine);
	const newest = again.getByRole("navigation", { name: "Versions" }).locator("li").first();
	await expect(newest).toContainText("Before a restore");
	await expect(again.getByRole("textbox", { name: /^Text of the version/ })).toHaveText("A very different line");
	expect(await again.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
	await nadia.close();
	await chidi.close();
});

test("an editor names the current version of a doc, finds it with the filter, and removes the name", async ({
	browser,
}) => {
	const context = await signIn(browser, "nadia", { viewport: { width: 360, height: 740 } });
	const page = await context.newPage();
	const doc = await createDoc(context, unique("Plan"), "The signed text.");
	await openDoc(page, doc);
	const dialog = await openHistory(page);
	const submitName = async (title: string, name: string) => {
		const form = page.getByRole("dialog", { name: title });
		await expect(form.getByRole("textbox", { name: "Name" })).toBeFocused();
		await page.keyboard.type(name);
		await page.keyboard.press("Enter");
		await expect(form).toHaveCount(0);
	};
	await dialog.getByRole("button", { name: "Name current version" }).press("Enter");
	await submitName("Name the current version", "Signed");
	const versions = dialog.getByRole("navigation", { name: "Versions" }).locator("li").getByRole("button");
	await expect(versions).toHaveCount(1);
	await expect(versions).toContainText("Signed");
	await expect(dialog.getByRole("textbox", { name: /^Text of the version/ })).toHaveText("The signed text.");
	await page.keyboard.press("Escape");

	// A restore from a backup, and then a change, make a version without a name.
	await call(context, "POST", `/api/v1/docs/${doc.id}`, { space_id: doc.spaceId, markdown: "The second text." });
	await restart(context, { id: doc.id, space_id: doc.spaceId });
	await call(context, "POST", `/api/v1/docs/${doc.id}`, { space_id: doc.spaceId, markdown: "The third text." });
	await openDoc(page, doc);
	await openHistory(page);
	await expect(versions).toHaveCount(2);
	const filter = dialog.getByRole("checkbox", { name: "Only versions with a name" });
	await filter.press("Space");
	await expect(versions).toHaveCount(1);
	await expect(dialog.getByRole("textbox", { name: /^Text of the version/ })).toHaveText("The signed text.");
	expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

	await dialog.getByRole("button", { name: "Rename version" }).press("Enter");
	await submitName("Rename this version", "Signed by all");
	await expect(versions).toContainText("Signed by all");

	// With a second name, the filter stays on, and the version without its name leaves the list.
	await dialog.getByRole("button", { name: "Name current version" }).press("Enter");
	await submitName("Name the current version", "Third");
	await expect(versions).toHaveCount(2);
	const text = dialog.getByRole("textbox", { name: /^Text of the version/ });
	const confirm = page.getByRole("dialog", { name: "Remove the name of this version?" });
	const removeName = async () => {
		await dialog.getByRole("button", { name: "Remove name" }).press("Enter");
		await expect(confirm).toContainText("The version stays for now.");
		await confirm.getByRole("button", { name: "Remove name" }).press("Enter");
		await expect(confirm).toHaveCount(0);
	};
	await expect(text).toHaveText("The third text.");
	await removeName();
	await expect(dialog.getByRole("button", { name: "Remove name" })).toBeFocused();
	await expect(versions).toHaveCount(1);
	await expect(text).toHaveText("The signed text.");
	// With the last name, the filter goes away, and the list shows all versions.
	await removeName();
	await expect(dialog.getByRole("navigation", { name: "Versions" })).toBeFocused();
	await expect(filter).toHaveCount(0);
	await expect(versions).toHaveCount(3);
	await expect(text).toHaveText("The signed text.");
	await context.close();
});

test("the history of a sheet shows the tabs of the version, and a viewer gets no history", async ({ browser }) => {
	const nadia = await signIn(browser, "nadia");
	const tomasz = await signIn(browser, "tomasz");
	const { item } = await call<{ item: { id: string; space_id: string } }>(nadia, "POST", "/api/v1/sheets", {
		name: unique("Budget"),
		cells: [{ cell: "A1", input: "Rent" }],
	});
	const { tabs } = await call<{ tabs: { id: string }[] }>(nadia, "POST", `/api/v1/sheets/${item.id}/tabs`, {
		name: "Costs",
	});
	const write = (input: string, tab_id?: string) =>
		call(nadia, "POST", `/api/v1/sheets/${item.id}/cells`, { tab_id, cells: [{ cell: "A1", input }] });
	await write("=6*7", tabs[1]?.id);
	await restart(nadia, item);
	await write("Food");

	const page = await nadia.newPage();
	await page.goto(`/sheets/${item.space_id}/${item.id}`);
	const dialog = await openHistory(page);
	await expect(dialog.getByRole("gridcell", { name: "Rent" })).toBeVisible();
	await dialog.getByRole("tab", { name: "Costs" }).click();
	await expect(dialog.getByRole("gridcell", { name: "42" })).toBeVisible();
	await dialog.getByRole("button", { name: "Restore version" }).click();
	await page
		.getByRole("dialog", { name: "Restore this version?" })
		.getByRole("button", { name: "Restore version" })
		.click();
	await expect(dialog).toHaveCount(0);
	await expect(page.getByRole("grid").getByRole("gridcell", { name: "Rent" })).toBeVisible();

	const { principal } = await call<{ principal: { id: string } }>(tomasz, "GET", "/api/v1/account");
	await call(nadia, "POST", `/api/v1/drive/items/${item.id}/permissions`, {
		principal_id: principal.id,
		role: "viewer",
	});
	const viewer = await tomasz.newPage();
	await viewer.goto(`/sheets/${item.space_id}/${item.id}`);
	await expect(viewer.getByRole("grid")).toBeVisible();
	await expect(viewer.getByRole("button", { name: "Version history" })).toHaveCount(0);
	await nadia.close();
	await tomasz.close();
});

test("an admin sets how long the versions stay, with a warning before the change", async ({ browser }) => {
	const context = await signIn(browser, "nadia");
	const page = await context.newPage();
	try {
		await page.goto("/admin/general");
		const card = page.getByRole("form", { name: "Version history" });
		const days = card.getByLabel("Days after a change replaced the version");
		await expect(days).toHaveValue("90");
		await days.fill("7");
		await expect(card.getByRole("status")).toContainText("more than 7 days ago");
		await card.getByLabel("No time limit").check();
		await expect(card.getByRole("status")).toContainText("no time limit");
		await card.getByRole("button", { name: "Save version history" }).click();
		await expect(page.getByText("The setting of the version history is saved.")).toBeVisible();
		await page.reload();
		await expect(card.getByLabel("No time limit")).toBeChecked();
	} finally {
		await call(context, "POST", "/api/v1/documents/version-settings", { max_days: 90 });
		await context.close();
	}
});

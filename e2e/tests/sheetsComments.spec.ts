import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { signIn, unique } from "../support/chat.ts";
import { call } from "../support/docs.ts";

// Comments in a sheet, with two people in two browsers. The tests of the dock have the access rules and the cells, and
// the browser tests of a doc have the rest of the panel.

interface Sheet {
	item: { id: string; space_id: string };
	tabs: { id: string; name: string }[];
	tab_id: string;
}

const panel = (page: Page) => page.getByRole("complementary", { name: "Comments" });
const cell = (page: Page, name: string) => page.locator(`[role=grid] td[id$="-${name}"]`);
const marks = (page: Page) => page.locator(".sheet-cell-commented");
const tab = (page: Page, name: string) => page.getByRole("tab", { name, exact: true });
const openSheet = async (page: Page, { item }: Sheet) => {
	await page.goto(`/sheets/${item.space_id}/${item.id}`);
	await expect(page.getByRole("grid")).toBeVisible();
};

/** A sheet with the tabs Sheet1 and Costs, and an input in B2 of Costs. */
async function newSheet(owner: BrowserContext, name: string): Promise<Sheet> {
	const { item } = await call<Sheet>(owner, "POST", "/api/v1/sheets", { name });
	const at = `/api/v1/sheets/${item.id}`;
	const sheet = await call<Sheet>(owner, "POST", `${at}/tabs`, { space_id: item.space_id, name: "Costs" });
	await call(owner, "POST", `${at}/cells`, {
		space_id: item.space_id,
		tab_id: sheet.tab_id,
		cells: [{ cell: "B2", input: "40" }],
	});
	return sheet;
}

async function share(owner: BrowserContext, sheet: Sheet, person: BrowserContext, role: string) {
	const { principal } = await call<{ principal: { id: string } }>(person, "GET", "/api/v1/account");
	await call(owner, "POST", `/api/v1/drive/items/${sheet.item.id}/permissions`, { principal_id: principal.id, role });
}

test("a commenter comments on a cell, and the owner opens it from Activity, changes the tab, replies and resolves", async ({
	browser,
}) => {
	const nadia = await signIn(browser, "nadia");
	const chidi = await signIn(browser, "chidi");
	try {
		const name = unique("Budget");
		const sheet = await newSheet(nadia, name);
		await share(nadia, sheet, chidi, "commenter");
		const theirs = await chidi.newPage();
		await openSheet(theirs, sheet);
		await tab(theirs, "Costs").click();
		await cell(theirs, "B2").click();
		await theirs.getByRole("button", { name: "Comment on B2" }).click();
		const box = panel(theirs).getByRole("textbox", { name: "Your comment" });
		await expect(box).toBeFocused();
		await box.fill("Is this right? @nadia ");
		await panel(theirs).getByRole("button", { name: "Comment", exact: true }).click();
		const thread = panel(theirs).getByRole("article");
		await expect(thread).toContainText("B2 in Costs");
		await expect(marks(theirs)).toHaveText("40, 1 comment thread");

		// The item of the feed opens the thread, in its tab and at its cell.
		const mine = await nadia.newPage();
		await mine.goto("/activity");
		await mine.getByRole("button", { name: new RegExp(`mentioned you in a comment on ${name}`) }).click();
		await expect(panel(mine).getByRole("article")).toHaveAttribute("aria-current", "true");
		await expect(tab(mine, "Costs")).toHaveAttribute("aria-selected", "true");
		await expect(cell(mine, "B2")).toHaveAttribute("aria-selected", "true");

		// The thread stays on its cell after a new name of the tab, and it is in the panel after the tab is gone.
		const at = `/api/v1/sheets/${sheet.item.id}/tabs/${sheet.tab_id}`;
		await call(nadia, "POST", `${at}/rename`, { space_id: sheet.item.space_id, name: "Spending" });
		await expect(thread).toContainText("B2 in Spending");
		await tab(mine, "Sheet1").click();
		await expect(marks(mine)).toHaveCount(0);
		await panel(mine).getByRole("button", { name: "B2 in Spending" }).click();
		await expect(cell(mine, "B2")).toHaveText(/^40/);
		await expect(marks(mine)).toHaveCount(1);
		await mine.request.delete(`${at}?space_id=${sheet.item.space_id}`, {
			headers: { origin: new URL(mine.url()).origin },
		});
		await expect(thread).toContainText("This tab is not in the sheet now.");
		await expect(marks(theirs)).toHaveCount(0);

		await panel(mine).getByRole("button", { name: "Reply" }).click();
		await mine.keyboard.type("We do not need it.");
		await panel(mine).getByRole("button", { name: "Reply" }).click();
		await expect(thread).toContainText("We do not need it.");
		await panel(mine).getByRole("button", { name: "Resolve", exact: true }).click();
		await expect(thread).toContainText("Resolved by Nadia");

		// A viewer sees no comments, and the open page changes at once.
		await share(nadia, sheet, chidi, "viewer");
		await expect(panel(theirs)).toHaveCount(0);
		await expect(theirs.getByRole("button", { name: /^Comment/ })).toHaveCount(0);
	} finally {
		await nadia.close();
		await chidi.close();
	}
});

test("a person comments on a cell and on the full sheet with only the keyboard, on a phone", async ({ browser }) => {
	const nadia = await signIn(browser, "nadia", { viewport: { width: 360, height: 740 } });
	try {
		const page = await nadia.newPage();
		await openSheet(page, await newSheet(nadia, unique("Costs")));
		await page.getByRole("grid").focus();
		await page.keyboard.press("ArrowDown");
		await page.keyboard.press("ControlOrMeta+Alt+m");
		await page.keyboard.type("Add a title.");
		await page.keyboard.press("ControlOrMeta+Enter");
		await expect(panel(page).getByRole("article")).toContainText("A2 in Sheet1");
		// Escape closes the panel, and the grid has the focus again.
		await page.keyboard.press("Escape");
		await expect(panel(page)).toHaveCount(0);
		await expect(page.getByRole("grid")).toBeFocused();
		await expect(marks(page)).toHaveCount(1);

		// On a cell with a thread, the same keys show the thread.
		await page.keyboard.press("ControlOrMeta+Alt+m");
		await expect(panel(page).getByRole("article")).toHaveAttribute("aria-current", "true");
		await panel(page).getByRole("button", { name: "New comment" }).press("Enter");
		await panel(page).getByRole("button", { name: "Full sheet" }).press("Enter");
		await expect(panel(page).getByRole("region", { name: "New comment" })).toContainText("About the full sheet");
		await panel(page).getByRole("textbox", { name: "Your comment" }).focus();
		await page.keyboard.type("Good.");
		await page.keyboard.press("ControlOrMeta+Enter");
		await expect(panel(page).getByRole("article").last()).toContainText("About the full sheet");
		const width = await page.evaluate(() => document.documentElement.scrollWidth);
		expect(width).toBe(360);
	} finally {
		await nadia.close();
	}
});

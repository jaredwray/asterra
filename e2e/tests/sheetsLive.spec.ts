import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { signIn, unique } from "../support/chat.ts";
import { call } from "../support/docs.ts";
import { BASE_URL } from "../support/server.ts";

// Two people in one sheet, each in a browser of their own. The tests of the dock have the rules of the socket, and the
// tests of the web app have each order of the events.

interface Sheet {
	item: { id: string; space_id: string };
	tabs: { id: string; name: string }[];
	cells: { cell: string; input: string; value: unknown }[];
}

async function principalId(context: BrowserContext): Promise<string> {
	return (await call<{ principal: { id: string } }>(context, "GET", "/api/v1/account")).principal.id;
}

async function share(owner: BrowserContext, sheet: Sheet, person: BrowserContext, role: "viewer" | "editor") {
	await call(owner, "POST", `/api/v1/drive/items/${sheet.item.id}/permissions`, {
		principal_id: await principalId(person),
		role,
	});
}

const write = (context: BrowserContext, sheet: Sheet, cells: Record<string, string>) =>
	call(context, "POST", `/api/v1/sheets/${sheet.item.id}/cells`, {
		space_id: sheet.item.space_id,
		cells: Object.entries(cells).map(([cell, input]) => ({ cell, input })),
	});

async function newSheet(context: BrowserContext, name: string, cells: Record<string, string>): Promise<Sheet> {
	const sheet = await call<Sheet>(context, "POST", "/api/v1/sheets", { name: unique(name) });
	await write(context, sheet, cells);
	return sheet;
}

async function openSheet(context: BrowserContext, sheet: Sheet): Promise<Page> {
	const page = await context.newPage();
	await page.goto(`/sheets/${sheet.item.space_id}/${sheet.item.id}`);
	await expect(page.getByRole("grid")).toBeVisible();
	return page;
}

const cell = (page: Page, name: string) => page.locator(`[role=grid] td[id$="-${name}"]`);

async function type(page: Page, name: string, text: string) {
	await cell(page, name).click();
	await page.keyboard.type(text);
	await page.keyboard.press("Enter");
}

async function remove(context: BrowserContext, path: string) {
	const removed = await context.request.delete(path, { headers: { origin: BASE_URL } });
	expect(removed.ok(), await removed.text()).toBe(true);
}

test("two people and an agent change one sheet at the same time, and each page shows all of it", async ({
	browser,
}) => {
	const nadia = await signIn(browser, "nadia");
	const chidi = await signIn(browser, "chidi");
	try {
		const sheet = await newSheet(nadia, "Budget", { A1: "1", B1: "2", C1: "=A1+B1" });
		await share(nadia, sheet, chidi, "editor");
		const mine = await openSheet(nadia, sheet);
		const theirs = await openSheet(chidi, sheet);
		await expect(mine.getByRole("list", { name: "Who has this sheet open" }).getByRole("listitem")).toHaveCount(1);

		// Different cells at the same time. No page shows a conflict.
		for (let row = 3; row < 8; row++) {
			await Promise.all([type(mine, `A${row}`, `n${row}`), type(theirs, `B${row}`, `c${row}`)]);
		}
		for (const page of [mine, theirs]) {
			for (let row = 3; row < 8; row++) {
				await expect(cell(page, `A${row}`)).toHaveText(`n${row}`);
				await expect(cell(page, `B${row}`)).toHaveText(`c${row}`);
			}
			await expect(page.getByRole("alert")).toHaveCount(0);
			await expect(page.getByText("Saved", { exact: true })).toBeVisible();
		}

		// The cell that the other person selected.
		await cell(theirs, "D4").click();
		await expect(mine.locator(".sheet-other-name")).toHaveText(/Chidi/);
		const place = await cell(mine, "D4").boundingBox();
		await expect
			.poll(async () => {
				const mark = await mine.locator(".sheet-other").boundingBox();
				return mark && place && Math.abs(mark.x - place.x) + Math.abs(mark.y - place.y);
			})
			.toBeLessThan(4);

		// A person types while somebody else changes the same cell. The typed text stays until the person leaves the cell.
		await cell(mine, "A1").click();
		await mine.keyboard.type("40");
		await write(chidi, sheet, { A1: "10" });
		await expect(cell(mine, "C1")).toHaveText("12");
		await expect(cell(theirs, "C1")).toHaveText("12");
		await expect(mine.getByRole("textbox", { name: "Input of cell A1" }).last()).toHaveValue("40");
		await mine.keyboard.press("Enter");
		await expect(cell(theirs, "C1")).toHaveText("42");

		// A person who opens a cell and types nothing keeps the change of the other person.
		await cell(mine, "B1").dblclick();
		await write(chidi, sheet, { B1: "5" });
		await expect(cell(mine, "C1")).toHaveText("45");
		await mine.keyboard.press("Enter");
		await cell(mine, "A9").click();
		await expect(cell(mine, "B1")).toHaveText("5");
		const saved = await call<Sheet>(nadia, "GET", `/api/v1/sheets/${sheet.item.id}`);
		expect(saved.cells.find((one) => one.cell === "B1")?.input).toBe("5");
	} finally {
		await nadia.close();
		await chidi.close();
	}
});

test("the page shows a message and a different tab after somebody deletes the open tab", async ({ browser }) => {
	const nadia = await signIn(browser, "nadia");
	const chidi = await signIn(browser, "chidi");
	try {
		const sheet = await newSheet(nadia, "Plan", { A1: "first tab" });
		const { tabs } = await call<Sheet>(nadia, "POST", `/api/v1/sheets/${sheet.item.id}/tabs`, { name: "Costs" });
		await share(nadia, sheet, chidi, "editor");
		const page = await openSheet(chidi, sheet);
		await page.getByRole("tab", { name: "Costs" }).click();
		await remove(nadia, `/api/v1/sheets/${sheet.item.id}/tabs/${tabs.find((tab) => tab.name === "Costs")?.id}`);
		await expect(page.getByText("Somebody deleted the tab Costs.")).toBeVisible();
		await expect(page.getByRole("tab")).toHaveCount(1);
		await expect(cell(page, "A1")).toHaveText("first tab");
	} finally {
		await nadia.close();
		await chidi.close();
	}
});

test("an editor who becomes a viewer keeps the sheet and cannot type, and a removed person loses it", async ({
	browser,
}) => {
	const nadia = await signIn(browser, "nadia");
	const chidi = await signIn(browser, "chidi");
	try {
		const sheet = await newSheet(nadia, "Draft", { A1: "private words" });
		await share(nadia, sheet, chidi, "editor");
		const page = await openSheet(chidi, sheet);
		await type(page, "A2", "typed");
		await expect(page.getByText("Saved", { exact: true })).toBeVisible();

		await share(nadia, sheet, chidi, "viewer");
		await expect(page.getByRole("status", { name: "View only" })).toBeVisible();
		await expect(cell(page, "A1")).toHaveText("private words");
		await expect(page.getByRole("grid")).toHaveAttribute("aria-readonly", "true");

		await remove(nadia, `/api/v1/drive/items/${sheet.item.id}/permissions/${await principalId(chidi)}`);
		await expect(page.getByText("This sheet does not exist, or you have no access to it.")).toBeVisible();
		await expect(page.getByText("private words")).toHaveCount(0);
	} finally {
		await nadia.close();
		await chidi.close();
	}
});

test("a sheet with no socket still shows the changes of others and saves", async ({ browser }) => {
	const nadia = await signIn(browser, "nadia");
	try {
		const sheet = await newSheet(nadia, "Notes", { A1: "one" });
		const page = await nadia.newPage();
		await page.routeWebSocket(/\/ws\/documents\//, (socket) => socket.close());
		await page.goto(`/sheets/${sheet.item.space_id}/${sheet.item.id}`);
		await expect(page.getByText("Not connected")).toBeVisible();
		await write(nadia, sheet, { B1: "two" });
		await type(page, "A2", "mine");
		await expect(cell(page, "B1")).toHaveText("two");
		const saved = await call<Sheet>(nadia, "GET", `/api/v1/sheets/${sheet.item.id}`);
		expect(saved.cells.map((one) => one.input).sort()).toEqual(["mine", "one", "two"]);
	} finally {
		await nadia.close();
	}
});

import { type BrowserContext, expect, test } from "@playwright/test";
import { createRoom, post, signIn, unique } from "../support/chat.ts";
import { call, createDoc, dropFiles, openDoc, pngFile, savedImages } from "../support/docs.ts";
import { BASE_URL } from "../support/server.ts";

// Who can open a document by its link, on the pages: the card in Chat, the shared drive that is open to everyone in
// the organization, and the public document. The tests of the dock have the rules for each kind of caller.

/** A new shared drive with the admin as its manager. */
async function newDrive(admin: BrowserContext, name: string): Promise<string> {
	const { principal } = await call<{ principal: { id: string } }>(admin, "GET", "/api/v1/account");
	const { shared_drive } = await call<{ shared_drive: { id: string } }>(admin, "POST", "/api/v1/drive/shared-drives", {
		name,
		members: [{ principal_id: principal.id, role: "manager" }],
	});
	return shared_drive.id;
}

test("a link to a secured document has a lock, and the name shows after the drive opens to everyone", async ({
	browser,
}) => {
	const admin = await signIn(browser, "tomasz");
	const reader = await signIn(browser, "chidi");
	const driveName = unique("Handbook");
	const docName = unique("Holidays");
	const driveId = await newDrive(admin, driveName);
	try {
		const { item } = await call<{ item: { id: string } }>(admin, "POST", "/api/v1/docs", {
			space_id: driveId,
			name: docName,
			markdown: "The office is closed on Friday.",
		});
		const path = `/docs/${driveId}/${item.id}`;
		const roomId = await createRoom(admin, unique("links").replaceAll(" ", "-"), [reader]);
		await post(admin, roomId, `Read ${BASE_URL}${path} and https://example.com/news.`);

		const page = await reader.newPage();
		await page.goto(`/chat/${roomId}`);
		const cards = page.getByRole("list", { name: "Documents" });
		await expect(cards.getByText("Secured document")).toBeVisible();
		await expect(cards.getByText("You do not have access.", { exact: false })).toBeVisible();
		await expect(page.getByText(docName)).toHaveCount(0);
		// A bare address of a different site is a link too.
		await expect(page.getByRole("link", { name: "https://example.com/news" })).toHaveAttribute(
			"href",
			"https://example.com/news",
		);

		const adminPage = await admin.newPage();
		await adminPage.goto("/admin/shared-drives");
		const card = adminPage.locator("details.admin-card").filter({ hasText: driveName });
		await card.locator("summary").click();
		await card.getByRole("combobox", { name: "General access" }).click();
		await adminPage.getByRole("option", { name: "Everyone in the organization" }).click();
		await expect(
			adminPage.getByText(`Everyone in the organization can use ${driveName} as a viewer.`, { exact: true }),
		).toBeVisible();
		await card.getByRole("checkbox", { name: "Agents also have this access" }).check();
		await expect(
			adminPage.getByText(`${driveName} as a viewer. Agents also have this access.`, { exact: false }),
		).toBeVisible();

		await page.reload();
		await expect(cards.getByText(`Doc in ${driveName}`)).toBeVisible();
		await expect(cards.getByText("Everyone in the organization")).toBeVisible();
		const opened = reader.waitForEvent("page");
		await cards.getByRole("link", { name: docName }).click();
		const docPage = await opened;
		await expect(docPage).toHaveURL(`${BASE_URL}${path}`);
		await expect(docPage.getByText("The office is closed on Friday.")).toBeVisible();
		await expect(docPage.getByText("View only")).toBeVisible();
	} finally {
		await call(admin, "POST", `/api/v1/drive/shared-drives/${driveId}/access`, { everyone_role: null });
		await admin.close();
		await reader.close();
	}
});

test("the owner makes a doc public in the share dialog, and a visitor reads it until the owner closes it", async ({
	browser,
}) => {
	const owner = await signIn(browser, "nadia");
	const visitor = await browser.newContext();
	try {
		const name = unique("Press kit");
		const doc = await createDoc(owner, name, "Words for the press.");
		const page = await owner.newPage();
		await openDoc(page, doc);
		await dropFiles(page, ".doc-body", [{ name: "logo.png", type: "image/png", bytes: pngFile(240, 160) }]);
		await savedImages(owner, doc.id, (images) => images.length === 1);
		const link = page.url();

		const outside = await visitor.newPage();
		await outside.goto(link);
		await expect(outside.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
		await expect(outside.getByText(name)).toHaveCount(0);

		await page.getByRole("button", { name: "Share", exact: true }).click();
		const dialog = page.getByRole("dialog");
		await dialog.getByRole("combobox", { name: "General access" }).click();
		await page.getByRole("option", { name: "Anyone with the link" }).click();
		await page.getByRole("button", { name: "Make public" }).click();
		await expect(
			dialog.getByText("Each person on the internet who has the link can read it.", { exact: false }),
		).toBeVisible();

		await outside.reload();
		await expect(outside.getByRole("heading", { name })).toBeVisible();
		await expect(outside.getByText("Words for the press.")).toBeVisible();
		await expect(outside.getByRole("textbox", { name: `Text of ${name}` })).toHaveAttribute("contenteditable", "false");
		// The page has no session, so the bytes of the image come from the public route.
		await expect(outside.locator(".doc-image")).toHaveClass(/doc-image-loaded/);
		// The link also goes to the sign-in page, for a person of the organization.
		await outside.getByRole("button", { name: "Sign in", exact: true }).click();
		await expect(outside.getByLabel("Password")).toBeVisible();

		await dialog.getByRole("combobox", { name: "General access" }).click();
		await page.getByRole("option", { name: "Only people with access" }).click();
		await expect(dialog.getByText("Only the people and agents in the list can open the link.")).toBeVisible();
		await outside.reload();
		await expect(outside.getByLabel("Password")).toBeVisible();
		await expect(outside.getByText("Words for the press.")).toHaveCount(0);
	} finally {
		await owner.close();
		await visitor.close();
	}
});

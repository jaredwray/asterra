import { readFileSync } from "node:fs";
import { devices, expect, type Locator, type Page, test } from "@playwright/test";
import { createRoom, openRoom, post, signIn, unique } from "../support/chat.ts";

// The build gets the version of Asterra from the root package.json (apps/web/vite.config.ts).
const rootPackage: { version: string } = JSON.parse(
	readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
);

test("the mark of Asterra in the rail shows the name and the version on hover", async ({ browser }) => {
	const context = await signIn(browser, "meiling");
	try {
		const page = await context.newPage();
		await page.goto("/");
		const mark = page
			.getByRole("navigation", { name: "Products" })
			.getByRole("link", { name: "Asterra, go to the inbox" });
		await expect(mark).toHaveAttribute("title", `Asterra - ${rootPackage.version}`);
	} finally {
		await context.close();
	}
});

/**
 * Shows or hides the on-screen keyboard of an iPhone. Safari keeps the size of the page, and makes only the
 * visual viewport smaller. Chromium has no such keyboard, so the test sets the height that the page reads.
 * `scale` is the pinch zoom: a zoom makes the visual viewport smaller by that factor.
 */
async function setVisibleHeight(page: Page, height: number, scale = 1): Promise<void> {
	await page.evaluate(
		(visual) => {
			const viewport = window.visualViewport;
			if (!viewport) throw new Error("The browser has no visual viewport");
			Object.defineProperty(viewport, "height", { configurable: true, get: () => visual.height });
			Object.defineProperty(viewport, "scale", { configurable: true, get: () => visual.scale });
			viewport.dispatchEvent(new Event("resize"));
		},
		{ height, scale },
	);
}

/** The top and the bottom of an element on the screen. */
async function edges(part: Locator): Promise<{ top: number; bottom: number }> {
	const box = await part.boundingBox();
	if (!box) throw new Error("The element is not on the page");
	return { top: box.y, bottom: box.y + box.height };
}

// The keyboard of an iPhone covers the bottom of the page. Without a smaller shell, Safari moves the full
// page up to show the field: the header and the first messages of a room go out of view.
test("on an iPhone, the shell stays above the on-screen keyboard", async ({ browser }) => {
	const { defaultBrowserType: _, ...phone } = devices["iPhone 13"];
	const context = await signIn(browser, "ingrid", phone);
	try {
		const roomId = await createRoom(context, unique("Keyboard"));
		await post(context, roomId, "a message above the keyboard");
		const page = await context.newPage();
		await openRoom(page, roomId);
		const full = page.viewportSize()?.height ?? 0;
		const visible = Math.round(full / 2);
		const shell = page.locator(".app");
		const box = page.locator(".chat-composer-box");
		expect((await edges(box)).bottom).toBeGreaterThan(visible);

		await page.getByRole("textbox", { name: /^Message / }).tap();
		await setVisibleHeight(page, visible);
		await expect.poll(async () => (await edges(shell)).bottom).toBe(visible);
		expect((await edges(page.locator(".chat-header"))).top).toBeGreaterThanOrEqual(0);
		expect((await edges(page.locator(".chat-message"))).top).toBeGreaterThanOrEqual(0);
		expect((await edges(page.locator(".chat-message"))).bottom).toBeLessThanOrEqual(visible);
		expect((await edges(box)).bottom).toBeLessThanOrEqual(visible);

		// A long draft: the box stays in the shell, with its Send button.
		await page.keyboard.insertText("a long draft ".repeat(120));
		const send = page.getByRole("button", { name: "Send the message" });
		await expect.poll(async () => (await edges(send)).bottom).toBeLessThanOrEqual(visible);
		expect((await edges(page.locator(".chat-header"))).top).toBeGreaterThanOrEqual(0);

		// A pinch zoom with the keyboard open: the shell keeps its height.
		await setVisibleHeight(page, visible / 2, 2);
		await expect.poll(async () => (await edges(shell)).bottom).toBe(visible);

		// The keyboard closes, and the shell fills the screen again. A pinch zoom alone is not a keyboard.
		await setVisibleHeight(page, full);
		await expect.poll(async () => (await edges(shell)).bottom).toBe(full);
		await setVisibleHeight(page, full / 2, 2);
		expect((await edges(shell)).bottom).toBe(full);
		await setVisibleHeight(page, full);

		// A field near the end of a page that scrolls: the page scrolls until the field shows above the keyboard.
		await page.goto("/mail/settings");
		const signature = page.getByRole("textbox", { name: "Signature" });
		await signature.tap();
		expect((await edges(signature)).bottom).toBeGreaterThan(visible);
		await setVisibleHeight(page, visible);
		await expect.poll(async () => (await edges(signature)).bottom).toBeLessThanOrEqual(visible);
	} finally {
		await context.close();
	}
});

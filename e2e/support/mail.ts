import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Loads a mail list again until `target` shows in it. Mail arrives through a queue, so the first load of the
 * list can come before the message.
 *
 * Each try waits for the end of the load of the list before it looks for `target`. If a try looks for a fixed
 * short time only, a list that loads longer than that time never shows: each try starts a new load.
 *
 * @param load Opens or reloads the page of the list.
 * @param timeout The time for all tries.
 */
export async function loadMailListUntil(
	page: Page,
	target: Locator,
	load: () => Promise<unknown>,
	timeout: number,
): Promise<void> {
	await expect(async () => {
		await load();
		// The Refresh button shows with the list. Before it, the web app did not start the load of the list.
		await expect(page.getByRole("button", { name: "Refresh" })).toBeVisible();
		await expect(page.getByText("Loading conversations…")).toBeHidden();
		// The list is complete now. A short time is sufficient for a row of the list.
		await expect(target).toBeVisible({ timeout: 1000 });
	}).toPass({ timeout });
}

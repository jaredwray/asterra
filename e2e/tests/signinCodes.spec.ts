import { expect, test } from "@playwright/test";
import { signIn } from "../support/chat.ts";
import { BASE_URL } from "../support/server.ts";

const JSON_HEADERS = { origin: BASE_URL, "content-type": "application/json" };
const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

// Sign-in codes with no AI call: the rules find a sure code at delivery. The list row shows a button with the
// code. One click puts the code on the clipboard and archives the conversation. Undo puts it back.
test("a person copies a sign-in code from the list, and the conversation leaves the inbox", async ({ browser }) => {
	const admin = await signIn(browser, "tomasz");
	const person = await signIn(browser, "ingrid");
	const sender = await signIn(browser, "rafael");
	try {
		await person.grantPermissions(["clipboard-read", "clipboard-write"]);
		// Only the sign-in code feature: the other tests change the auto labels at the same time.
		const aiSettings = await admin.request.post("/api/v1/ai/settings", {
			headers: JSON_HEADERS,
			data: {
				enabled: true,
				account_id: "0123456789abcdef0123456789abcdef",
				gateway_id: "asterra-e2e",
				allowed_models: [MODEL],
				features: { mail_signin_code: { enabled: true, model: MODEL } },
			},
		});
		expect(aiSettings.ok(), await aiSettings.text()).toBe(true);

		const page = await person.newPage();
		await page.goto("/mail/settings");
		const ai = page.getByRole("region", { name: "AI features" });
		const setting = ai.getByRole("checkbox", { name: /Copy button for sign-in codes/ });
		await setting.click();
		await expect(setting).toBeChecked();
		await page.getByRole("link", { name: "Back to the inbox" }).click();

		const subject = `Sign in to Orbit ${Date.now().toString(36)}`;
		const code = String(100_000 + Math.floor(Math.random() * 900_000));
		const sent = await sender.request.post("/api/v1/mail/messages", {
			headers: JSON_HEADERS,
			data: {
				to: ["ingrid@example.com"],
				subject,
				text: `Your verification code is ${code}.\n\nIt expires in 10 minutes.`,
			},
		});
		expect(sent.ok(), await sent.text()).toBe(true);

		const row = page.getByRole("listitem").filter({ hasText: subject });
		const button = row.getByRole("button", { name: `Copy the sign-in code ${code} and archive: ${subject}` });
		await expect(async () => {
			await page.reload();
			await expect(button).toBeVisible({ timeout: 1000 });
		}).toPass({ timeout: 20_000 });
		await expect(button).toHaveText(code);

		await button.click();
		await expect(page.getByText("Code copied. Conversation archived.")).toBeVisible();
		expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(code);
		await expect(row).toHaveCount(0);

		await page
			.locator(".toast")
			.filter({ hasText: "Code copied. Conversation archived." })
			.getByRole("button", { name: "Undo" })
			.click();
		await expect(row).toHaveCount(1);
	} finally {
		await admin.close();
		await person.close();
		await sender.close();
	}
});

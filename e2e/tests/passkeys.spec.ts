import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { signIn, unique } from "../support/chat.ts";
import { BASE_URL } from "../support/server.ts";

const PASSWORD = "a passkey test password";

/** Gives the page an authenticator of Chromium that checks the person, as a laptop with a fingerprint reader does. */
async function addAuthenticator(page: Page): Promise<void> {
	const devtools = await page.context().newCDPSession(page);
	await devtools.send("WebAuthn.enable");
	await devtools.send("WebAuthn.addVirtualAuthenticator", {
		options: {
			protocol: "ctap2",
			transport: "internal",
			hasResidentKey: true,
			hasUserVerification: true,
			isUserVerified: true,
			automaticPresenceSimulation: true,
		},
	});
}

/** A new person, so the passkeys and the ended sessions change no other test. */
async function newPerson(admin: BrowserContext): Promise<{ id: string; name: string; address: string }> {
	const name = unique("Passkey person");
	const address = `${unique("passkey")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")}@example.com`;
	const created = await admin.request.post("/api/v1/directory/principals", {
		headers: { origin: BASE_URL, "content-type": "application/json" },
		data: { kind: "human", display_name: name, address, password: PASSWORD },
	});
	expect(created.ok(), `person: ${await created.text()}`).toBe(true);
	const { principal } = (await created.json()) as { principal: { id: string } };
	return { id: principal.id, name, address };
}

test("a person adds a passkey, signs in with it, and an admin removes it", async ({ browser, page }) => {
	const admin = await signIn(browser, "nadia");
	try {
		const person = await newPerson(admin);
		await addAuthenticator(page);
		await page.goto("/settings/security");
		await page.getByLabel("Address", { exact: true }).fill(person.address);
		await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
		await page.getByRole("button", { name: "Sign in", exact: true }).click();

		const card = page.getByRole("region", { name: "Passkeys" });
		await expect(card.getByText("You have no passkeys.")).toBeVisible();
		await card.getByRole("button", { name: "Add passkey" }).click();
		const dialog = page.getByRole("dialog", { name: "Add passkey" });
		await dialog.getByLabel("Name").fill("Work laptop");
		await dialog.getByLabel("Current password").fill("a wrong password");
		await dialog.getByRole("button", { name: "Continue" }).click();
		await expect(dialog.getByRole("alert")).toContainText("The current password is not correct.");
		await dialog.getByLabel("Current password").fill(PASSWORD);
		await dialog.getByRole("button", { name: "Continue" }).click();
		await expect(dialog).toHaveCount(0);
		await expect(card.getByRole("listitem")).toContainText(["Work laptop"]);
		await expect(card.getByRole("listitem")).toContainText(["Not used yet."]);

		const signOut = () => page.request.post("/auth/sign-out", { headers: { origin: BASE_URL } });
		await signOut();
		await page.goto("/settings/security");
		await page.getByRole("button", { name: "Sign in with a passkey" }).click();
		await expect(card.getByRole("listitem")).toContainText(["Last used"]);

		const adminPage = await admin.newPage();
		await adminPage.goto(`/admin/members/${person.id}`);
		await adminPage.getByRole("button", { name: "Remove passkey Work laptop" }).click();
		await adminPage.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).click();
		await expect(adminPage.getByText("No passkeys.")).toBeVisible();

		// The remove ended the session, and the passkey on the device does not sign in again.
		await page.goto("/settings/security");
		await page.getByRole("button", { name: "Sign in with a passkey" }).click();
		await expect(page.getByRole("alert")).toContainText("This passkey cannot sign in.");
	} finally {
		await admin.close();
	}
});

import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { signIn, unique } from "../support/chat.ts";
import { BASE_URL } from "../support/server.ts";
import { totpNow } from "../support/totp.ts";

const PASSWORD = "a passkey test password";

/**
 * Gives the page authenticators of Chromium that check the person: `internal` is a laptop with a fingerprint reader,
 * and `usb` is a security key with a PIN. The result adds one more, as a person who puts a key in the port does.
 * Without `present`, nobody touches the authenticator, so the browser waits.
 */
async function addAuthenticator(page: Page, first: "internal" | "usb", { present = true } = {}) {
	const devtools = await page.context().newCDPSession(page);
	await devtools.send("WebAuthn.enable");
	const add = (transport: "internal" | "usb") =>
		devtools.send("WebAuthn.addVirtualAuthenticator", {
			options: {
				protocol: "ctap2",
				transport,
				hasResidentKey: true,
				hasUserVerification: true,
				isUserVerified: true,
				automaticPresenceSimulation: present,
			},
		});
	await add(first);
	return add;
}

/** Opens **Settings › Security** as a person with no session, and sends the address and the password. */
async function openSecurity(page: Page, address: string): Promise<void> {
	await page.goto("/settings/security");
	await page.getByLabel("Address", { exact: true }).fill(address);
	await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
	await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

const passkeyCard = (page: Page) => page.getByRole("region", { name: "Passkeys and security keys" });
const passkeySignIn = (page: Page) => page.getByRole("button", { name: "Sign in with a passkey or security key" });
const signOut = (page: Page) => page.request.post("/auth/sign-out", { headers: { origin: BASE_URL } });

/** A new person, so the passkeys and the ended sessions change no other test. */
async function newPerson(
	admin: BrowserContext,
	{ invite = false } = {},
): Promise<{ id: string; name: string; address: string; invite: string | null }> {
	const name = unique("Passkey person");
	const address = `${unique("passkey")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")}@example.com`;
	const created = await admin.request.post("/api/v1/directory/principals", {
		headers: { origin: BASE_URL, "content-type": "application/json" },
		data: { kind: "human", display_name: name, address, ...(invite ? {} : { password: PASSWORD }) },
	});
	expect(created.ok(), `person: ${await created.text()}`).toBe(true);
	const body = (await created.json()) as { principal: { id: string }; invite: { url: string } | null };
	return { id: body.principal.id, name, address, invite: body.invite?.url ?? null };
}

test("a person adds a passkey, signs in with it, and an admin removes it", async ({ browser, page }) => {
	const admin = await signIn(browser, "nadia");
	try {
		const person = await newPerson(admin);
		await addAuthenticator(page, "internal");
		await openSecurity(page, person.address);

		const card = passkeyCard(page);
		await expect(card.getByText("You have no passkeys and no security keys.")).toBeVisible();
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

		await card.getByRole("button", { name: "Rename passkey Work laptop" }).click();
		const rename = page.getByRole("dialog", { name: "Rename passkey" });
		await expect(rename.getByLabel("Name")).toHaveValue("Work laptop");
		await rename.getByLabel("Name").fill("Home laptop");
		await rename.getByRole("button", { name: "Rename" }).click();
		await expect(rename).toHaveCount(0);
		await expect(card.getByRole("listitem")).toContainText(["Home laptop"]);

		await signOut(page);
		await page.goto("/settings/security");
		await passkeySignIn(page).click();
		await expect(card.getByRole("listitem")).toContainText(["Last used"]);

		const adminPage = await admin.newPage();
		await adminPage.goto(`/admin/members/${person.id}`);
		// Only the person gives a name to a passkey.
		await expect(adminPage.getByRole("button", { name: "Rename passkey Home laptop" })).toHaveCount(0);
		await adminPage.getByRole("button", { name: "Remove passkey Home laptop" }).click();
		await adminPage.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).click();
		await expect(adminPage.getByText("No passkeys and no security keys.")).toBeVisible();

		// The remove ended the session, and the passkey on the device does not sign in again.
		await page.goto("/settings/security");
		await passkeySignIn(page).click();
		await expect(page.getByRole("alert")).toContainText("This passkey or security key cannot sign in.");
	} finally {
		await admin.close();
	}
});

test("a person adds a physical security key on a device that also has passkeys, and signs in with it", async ({
	browser,
	page,
}) => {
	const admin = await signIn(browser, "nadia");
	try {
		const person = await newPerson(admin);
		const addMore = await addAuthenticator(page, "internal");
		await openSecurity(page, person.address);
		const card = passkeyCard(page);
		await card.getByRole("button", { name: "Add security key" }).click();
		const dialog = page.getByRole("dialog", { name: "Add security key" });
		await dialog.getByLabel("Name").fill("Blue key");
		await dialog.getByLabel("Current password").fill(PASSWORD);
		await dialog.getByRole("button", { name: "Continue" }).click();
		// The device answers at once when the page lets it. The page asks for a key, so it waits for one.
		await expect(dialog.getByRole("button", { name: "Waiting for your key…" })).toBeVisible();
		await page.waitForTimeout(1000);
		await expect(dialog).toBeVisible();
		await addMore("usb");
		await expect(dialog).toHaveCount(0);
		await expect(card.getByRole("listitem")).toContainText(["Security key. Added"]);

		await signOut(page);
		await page.goto("/settings/security");
		await passkeySignIn(page).click();
		await expect(card.getByRole("listitem")).toContainText(["Last used"]);
		await expect(card.getByRole("button", { name: "Remove security key Blue key" })).toBeVisible();
	} finally {
		await admin.close();
	}
});

test("a new person adds a passkey and two-step verification after the invite, and then the passkey is the second step", async ({
	browser,
	page,
}) => {
	const admin = await signIn(browser, "nadia");
	try {
		const { address, invite } = await newPerson(admin, { invite: true });
		await addAuthenticator(page, "internal");
		await page.goto(invite as string);
		await page.getByLabel("New password").fill(PASSWORD);
		await page.getByLabel("Type the password again").fill(PASSWORD);
		await page.getByRole("button", { name: "Set password and sign in" }).click();
		await expect(page.getByRole("heading", { name: "Protect your account" })).toBeVisible();
		// The link holds a secret, so the address bar does not keep it while the person does these steps.
		await expect(page).not.toHaveURL(/invite/);

		// The person typed the password a moment ago, so neither step asks for it again.
		await page.getByRole("button", { name: "Add passkey" }).click();
		const dialog = page.getByRole("dialog", { name: "Add passkey" });
		await dialog.getByLabel("Name").fill("New laptop");
		await expect(dialog.getByLabel("Current password")).toHaveCount(0);
		await dialog.getByRole("button", { name: "Continue" }).click();
		await expect(page.getByRole("listitem").filter({ hasText: "New laptop" })).toBeVisible();
		await page.getByRole("button", { name: "Set up two-step verification" }).click();
		const secret = ((await page.locator(".totp-secret").textContent()) ?? "").replace(/\s/g, "");
		await page.getByLabel("Code", { exact: true }).fill(totpNow(secret));
		await page.getByRole("button", { name: "Turn on" }).click();
		await expect(page.getByText("Two-step verification is on.").first()).toBeVisible();
		await page.getByRole("button", { name: "Continue to Asterra" }).click();
		await expect(page.getByRole("heading", { name: "Protect your account" })).toHaveCount(0);

		// The passkey comes first, with no click.
		await signOut(page);
		await openSecurity(page, address);
		const card = passkeyCard(page);
		await expect(card.getByRole("listitem")).toContainText(["Last used"]);

		// A browser that does not have the passkey waits for it. The link gives the code in place of it.
		const elsewhere = await browser.newContext();
		try {
			const other = await elsewhere.newPage();
			await addAuthenticator(other, "usb", { present: false });
			await openSecurity(other, address);
			await expect(other.getByText("Use your passkey or your security key.")).toBeVisible();
			await other.getByRole("button", { name: "Use a code from your authenticator app" }).click();
			await other.getByLabel("Code", { exact: true }).fill(totpNow(secret, 1));
			await other.getByRole("button", { name: "Verify" }).click();
			await expect(passkeyCard(other).getByRole("listitem")).toContainText(["New laptop"]);
		} finally {
			await elsewhere.close();
		}
	} finally {
		await admin.close();
	}
});

// The number stays high: the other tests of this file sign in from the same network.
test("an admin changes the limit of passkey sign-ins in Admin › General", async ({ browser }) => {
	const admin = await signIn(browser, "nadia");
	try {
		const page = await admin.newPage();
		await page.goto("/admin/general");
		const card = page.getByRole("form", { name: "Passkey sign-in limit" });
		const field = card.getByLabel("Passkey sign-ins per minute from one network");
		const save = card.getByRole("button", { name: "Save the limit" });
		await expect(field).toHaveValue("60");
		await expect(save).toBeDisabled();
		await field.fill("1001");
		await save.click();
		await expect(card.getByRole("alert")).toHaveText("Enter a whole number from 5 to 1000.");
		await field.fill("120");
		await save.click();
		await expect(page.getByText("Asterra saved the passkey sign-in limit.")).toBeVisible();
		await page.reload();
		await expect(field).toHaveValue("120");
	} finally {
		await admin.request.post("/api/v1/directory/sign-in-settings", {
			headers: { origin: BASE_URL, "content-type": "application/json" },
			data: { passkey_starts_per_minute: 60 },
		});
		await admin.close();
	}
});

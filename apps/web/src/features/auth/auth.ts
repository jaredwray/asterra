import { ApiError, PasskeySignInOptions, type SignInInput, SignInResult } from "@asterra/contracts";
import { getPasskeyAnswer } from "../../lib/passkeys.ts";

// The /auth/* endpoints are not operations, so they use plain fetch. Each other call goes through
// the typed client in lib/api.ts.

async function problemOf(response: Response): Promise<ApiError> {
	const problem = (await response.json().catch(() => ({}))) as Record<string, unknown>;
	return new ApiError(response.status, problem);
}

// The session cookie belongs to the browser. A second tab must reopen its sockets under the new account.
const SESSION_CHANGED = "asterra-session-changed";

export function announceSessionChange(): void {
	try {
		localStorage.setItem(SESSION_CHANGED, crypto.randomUUID());
	} catch {
		// Storage can be unavailable in a private browser.
	}
}

export function onSessionChange(listener: () => void): () => void {
	const changed = (event: StorageEvent) => {
		if (event.key === SESSION_CHANGED) listener();
	};
	window.addEventListener("storage", changed);
	return () => window.removeEventListener("storage", changed);
}

/**
 * Sends the address, the password and, on the second step, the answer of a passkey or the TOTP code. A success sets
 * an HttpOnly session cookie. `totp_required` means that the password is correct and the person must do the second
 * step. The result has `passkey` when the person can do it with a passkey.
 */
export async function createSession(input: SignInInput): Promise<SignInResult> {
	const result = await postAuth("/auth/session", input, SignInResult);
	if (result.status === "signed_in") announceSessionChange();
	return result;
}

/** The part of a schema of the contracts that `postAuth` uses. */
interface AnswerSchema<T> {
	safeParse(value: unknown): { success: true; data: T } | { success: false };
}

/** Sends JSON to a sign-in route, and reads the answer with its schema. */
async function postAuth<T>(path: string, body: unknown, schema: AnswerSchema<T>): Promise<T> {
	const response = await fetch(path, {
		method: "POST",
		headers: { "content-type": "application/json", accept: "application/problem+json, application/json" },
		body: JSON.stringify(body),
		credentials: "same-origin",
	});
	if (!response.ok) throw await problemOf(response);
	const result = schema.safeParse(await response.json().catch(() => null));
	if (!result.success) {
		throw new Error("This page and the server are different versions. Reload the page to get the current version.");
	}
	return result.data;
}

/**
 * Signs in with a passkey: the browser shows the passkeys of this host, and the selected one names the person. A
 * success sets the session cookie. Returns false when the person closed the dialog of the browser.
 */
export async function createPasskeySession(): Promise<boolean> {
	const answer = await getPasskeyAnswer(await postAuth("/auth/passkey/options", {}, PasskeySignInOptions));
	if (!answer) return false;
	await postAuth("/auth/passkey", answer, SignInResult);
	announceSessionChange();
	return true;
}

/**
 * Ends the session on the server. The cookie is HttpOnly, so only the server can end it: a failed
 * call throws, and the app stays signed in instead of showing a sign-out that did not happen.
 */
export async function endSession(): Promise<void> {
	const response = await fetch("/auth/sign-out", { method: "POST", credentials: "same-origin" });
	if (!response.ok) throw await problemOf(response);
	announceSessionChange();
}

export const SIGN_OUT_FAILED = "Sign-out did not finish, so you are still signed in. Try again.";

const UNAVAILABLE = "Asterra is not available. Examine your connection, then try again.";

export function signInErrorMessage(error: unknown): string {
	if (error instanceof ApiError) {
		if (error.status === 400) return "Enter your address, your password and, if asked, the 6-digit code.";
		// The limit of passkey sign-ins has its own text: it tells the person to use the password.
		if (error.status === 429 && error.code !== "rate_limited")
			return "Too many attempts. Wait a moment, then try again.";
		return error.message;
	}
	return error instanceof Error && error.message ? error.message : UNAVAILABLE;
}

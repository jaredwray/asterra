// The server check of a Turnstile token. Only the Worker knows the secret key.

export const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/**
 * True when Cloudflare accepts the token. With `action`, the widget must have the same action, so a token from
 * one form is not valid for a different form. The test keys of Turnstile give no action, so the check skips it
 * for them.
 */
export async function verifyTurnstile(
	fetcher: typeof fetch,
	secret: string,
	token: unknown,
	action?: string,
): Promise<boolean> {
	if (typeof token !== "string" || token.length === 0 || token.length > 2048) return false;
	const form = new FormData();
	form.set("secret", secret);
	form.set("response", token);
	try {
		const response = await fetcher(TURNSTILE_VERIFY_URL, { method: "POST", body: form });
		if (!response.ok) return false;
		const result = (await response.json()) as {
			success?: unknown;
			action?: unknown;
			metadata?: { result_with_testing_key?: unknown };
		};
		// A test secret key of Cloudflare accepts each token and gives no action. The action check then adds nothing.
		const testing = result.metadata?.result_with_testing_key === true;
		return result.success === true && (action === undefined || testing || result.action === action);
	} catch {
		return false;
	}
}

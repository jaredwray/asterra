// Stateless tokens for the links of the newsletter mail: HMAC-SHA-256 of the purpose, the row id and, for a
// confirmation, the expiry. A token for one purpose or one row is never valid for another.

export const MIN_SECRET_LENGTH = 32;
/** A confirmation link works for 48 hours. */
export const CONFIRM_TTL_MS = 48 * 60 * 60 * 1000;

type Purpose = "confirm" | "unsubscribe";

const encoder = new TextEncoder();

function toBase64Url(bytes: ArrayBuffer): string {
	let binary = "";
	for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function hmac(secret: string, message: string): Promise<string> {
	const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
		"sign",
	]);
	return toBase64Url(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

/** Compares two strings in a time that does not depend on where they differ. */
function equal(a: string, b: string): boolean {
	const left = encoder.encode(a);
	const right = encoder.encode(b);
	if (left.length !== right.length) return false;
	let diff = 0;
	for (let index = 0; index < left.length; index++) diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
	return diff === 0;
}

function message(purpose: Purpose, id: string, exp?: number): string {
	return exp === undefined ? `${purpose}:${id}` : `${purpose}:${id}:${exp}`;
}

export function signConfirm(secret: string, id: string, exp: number): Promise<string> {
	return hmac(secret, message("confirm", id, exp));
}

export function signUnsubscribe(secret: string, id: string): Promise<string> {
	return hmac(secret, message("unsubscribe", id));
}

export async function verifyConfirm(secret: string, id: string, exp: number, token: string): Promise<boolean> {
	return equal(await signConfirm(secret, id, exp), token);
}

export async function verifyUnsubscribe(secret: string, id: string, token: string): Promise<boolean> {
	return equal(await signUnsubscribe(secret, id), token);
}

/** A new row id: 16 random bytes as hex. */
export function newId(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

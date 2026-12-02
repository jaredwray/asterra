// Stateless tokens for the links of the newsletter mail: HMAC-SHA-256 of the purpose, the row id and, for a
// confirmation, the expiry. A token for one purpose or one row is never valid for another.
import { sameString as equal, hmac } from "../lib/crypto.ts";

export { newId } from "../lib/crypto.ts";

export const MIN_SECRET_LENGTH = 32;
/** A confirmation link works for 48 hours. */
export const CONFIRM_TTL_MS = 48 * 60 * 60 * 1000;

type Purpose = "confirm" | "unsubscribe";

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

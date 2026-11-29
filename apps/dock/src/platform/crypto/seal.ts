import { log } from "../log/log.ts";
import { OperationError } from "../operations/errors.ts";
import { base64ToBytes, base64UrlEncode } from "./crypto.ts";

/**
 * Encryption at rest for the secrets that the Worker must read back: keys, tokens and signing secrets.
 * The AES key comes from the optional Worker secret ENCRYPTION_KEY.
 *
 * - With ENCRYPTION_KEY, `sealSecret` encrypts a value. Without it, `sealSecret` returns the value as it is.
 * - `openSecret` reads the two forms, so a row from before ENCRYPTION_KEY stays readable.
 * - A sealed value is `enc:v2:<base64url IV>.<base64url ciphertext and tag>`.
 * - The cipher is AES-256-GCM, with a random IV of 96 bits for each value.
 * - The AES key is HKDF-SHA-256 of ENCRYPTION_KEY, with the salt `KEY_SALT` and the info `KEY_INFO`.
 * - The slot (the purpose and the row) is the additional data of AES-GCM. A value does not open in a
 *   different column or in a different row.
 * - A value of version 1 (`enc:v1:`) has only the purpose as its additional data. It stays readable, and the
 *   next write of its secret seals it in version 2.
 *
 * A change of the salt, the info, the additional data or the format needs a new version prefix.
 */

/** The start of each value that `sealSecret` writes. No plaintext value of a covered column starts with it. */
export const SEALED_PREFIX = "enc:v2:";

/** The start of a value of version 1, which binds the value only to its column. */
export const V1_PREFIX = "enc:v1:";

/**
 * The start of a sealed value of each version, also of a later version. A value of a version that this Worker does
 * not know does not open, so a rollback never uses a sealed value of a later release as plaintext.
 */
const ANY_SEALED = /^enc:v[0-9]+:/;

/** The minimum length of ENCRYPTION_KEY, as for SETUP_TOKEN. A shorter value seals nothing. */
export const ENCRYPTION_KEY_MIN_LENGTH = 32;

/**
 * The place of a stored secret. `purpose` is a stable name of the column, such as `ai_settings.api_token`.
 * `row` is the primary key of the row, as text. A table with one row uses `"1"`.
 */
export interface SecretSlot {
	purpose: string;
	row: string;
}

const KEY_SALT = "asterra/encryption-key/v1";
const KEY_INFO = "asterra secret at rest, AES-256-GCM";
const IV_BYTES = 12;
/** The tag of AES-GCM has 16 bytes, so a shorter ciphertext is not valid. */
const TAG_BYTES = 16;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The bindings that the helper reads. Each `Env` has them. */
export type SealEnv = Pick<Env, "ENCRYPTION_KEY">;

/** Why a sealed value did not open. `no_key`: ENCRYPTION_KEY is not set. `bad_key`: it is too short. */
export type OpenFailure = "no_key" | "bad_key" | "failed";

export type OpenedSecret = { ok: true; value: string } | { ok: false; reason: OpenFailure };

// One AES key for each isolate. The value of ENCRYPTION_KEY names the entry, so a different value gets its own key.
let cached: { secret: string; key: Promise<CryptoKey> } | null = null;

function deriveKey(secret: string): Promise<CryptoKey> {
	if (cached?.secret === secret) return cached.key;
	const key = (async () => {
		const material = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
		return await crypto.subtle.deriveKey(
			{ name: "HKDF", hash: "SHA-256", salt: encoder.encode(KEY_SALT), info: encoder.encode(KEY_INFO) },
			material,
			{ name: "AES-GCM", length: 256 },
			false,
			["encrypt", "decrypt"],
		);
	})();
	cached = { secret, key };
	return key;
}

function keyState(env: SealEnv): "missing" | "too_short" | "ready" {
	const secret = env.ENCRYPTION_KEY;
	if (!secret) return "missing";
	return secret.length < ENCRYPTION_KEY_MIN_LENGTH ? "too_short" : "ready";
}

function base64UrlToBytes(text: string): Uint8Array {
	if (!/^[A-Za-z0-9_-]+$/.test(text)) throw new Error("not base64url");
	return base64ToBytes(text.replaceAll("-", "+").replaceAll("_", "/"));
}

/** True when the stored value is in a sealed form of any version, also a version that this Worker does not know. */
export function isSealed(stored: string): boolean {
	return ANY_SEALED.test(stored);
}

/** The additional data of version 2. JSON keeps the two parts apart, whatever text they contain. */
function boundData(slot: SecretSlot): Uint8Array {
	return encoder.encode(JSON.stringify([slot.purpose, slot.row]));
}

/** Throws `unavailable` when ENCRYPTION_KEY is set and too short. Call it to stop a request before its side effects. */
export function requireUsableKey(env: SealEnv): void {
	if (keyState(env) === "too_short") {
		throw new OperationError(
			"unavailable",
			`The ENCRYPTION_KEY Worker secret must have at least ${ENCRYPTION_KEY_MIN_LENGTH} characters. The Worker saves no secret until it does.`,
		);
	}
}

/**
 * The form of a secret that goes into storage. With ENCRYPTION_KEY, the result is sealed. Without it, the
 * result is the plaintext. `slot` names the column and the row of the value. Use the same slot to open it.
 *
 * Throws `unavailable` when ENCRYPTION_KEY is set and too short: the Worker then writes no secret. Throws
 * `invalid` for a plaintext that starts with a sealed prefix, because a reader cannot tell it from a
 * sealed value.
 */
export async function sealSecret(env: SealEnv, slot: SecretSlot, plaintext: string): Promise<string> {
	requireUsableKey(env);
	if (isSealed(plaintext))
		throw new OperationError("invalid", "A secret cannot start with enc:v and a number and a colon.");
	if (keyState(env) === "missing") return plaintext;
	const key = await deriveKey(env.ENCRYPTION_KEY as string);
	const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
	const ciphertext = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv, additionalData: boundData(slot) },
		key,
		encoder.encode(plaintext),
	);
	return `${SEALED_PREFIX}${base64UrlEncode(iv)}.${base64UrlEncode(new Uint8Array(ciphertext))}`;
}

/** `sealSecret` for a column that can be null. */
export async function sealOptionalSecret(
	env: SealEnv,
	slot: SecretSlot,
	plaintext: string | null,
): Promise<string | null> {
	return plaintext === null ? null : await sealSecret(env, slot, plaintext);
}

function cannotOpen(slot: SecretSlot, reason: OpenFailure): OpenedSecret {
	// The line has the purpose, the row and the reason only. It never has the value or ENCRYPTION_KEY.
	log("error", "sealed secret cannot open", { purpose: slot.purpose, row: slot.row, reason });
	return { ok: false, reason };
}

/**
 * The plaintext of a stored secret. A value without a sealed prefix is plaintext from before ENCRYPTION_KEY:
 * the result is that value. A sealed value opens only with the ENCRYPTION_KEY and the slot of its seal. A
 * value of version 1 opens with the purpose of its seal in each row.
 *
 * The function does not throw for a value that does not open. It writes one error line and gives the
 * reason. The caller then acts as if the secret is not set.
 */
export async function openSecret(env: SealEnv, slot: SecretSlot, stored: string): Promise<OpenedSecret> {
	if (!isSealed(stored)) return { ok: true, value: stored };
	const state = keyState(env);
	if (state === "missing") return cannotOpen(slot, "no_key");
	if (state === "too_short") return cannotOpen(slot, "bad_key");
	const v1 = stored.startsWith(V1_PREFIX);
	if (!v1 && !stored.startsWith(SEALED_PREFIX)) return cannotOpen(slot, "failed");
	try {
		// The two prefixes have the same length.
		const [ivText, ciphertextText, ...rest] = stored.slice(SEALED_PREFIX.length).split(".");
		if (!ivText || !ciphertextText || rest.length > 0) return cannotOpen(slot, "failed");
		const iv = base64UrlToBytes(ivText);
		const ciphertext = base64UrlToBytes(ciphertextText);
		if (iv.byteLength !== IV_BYTES || ciphertext.byteLength < TAG_BYTES) return cannotOpen(slot, "failed");
		const key = await deriveKey(env.ENCRYPTION_KEY as string);
		const plaintext = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv, additionalData: v1 ? encoder.encode(slot.purpose) : boundData(slot) },
			key,
			ciphertext,
		);
		return { ok: true, value: decoder.decode(plaintext) };
	} catch {
		// A wrong ENCRYPTION_KEY, a wrong slot and a changed value all fail the tag check of AES-GCM.
		return cannotOpen(slot, "failed");
	}
}

/** The plaintext of a stored secret, or null when the column is null or the value does not open. */
export async function openSecretOrNull(env: SealEnv, slot: SecretSlot, stored: string | null): Promise<string | null> {
	if (stored === null) return null;
	const opened = await openSecret(env, slot, stored);
	return opened.ok ? opened.value : null;
}

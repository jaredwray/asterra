import { log } from "../log/log.ts";
import { OperationError } from "../operations/errors.ts";
import { base64ToBytes, base64UrlEncode } from "./crypto.ts";

/**
 * Encryption at rest for the secrets that the Worker must read back: keys, tokens and signing secrets.
 * The AES key comes from the Worker secret ENCRYPTION_KEY.
 *
 * - `sealSecret` encrypts a value. Without a usable ENCRYPTION_KEY, it throws: the Worker stores no secret as
 *   plaintext.
 * - A sealed value is `<base64url IV>.<base64url ciphertext and tag>`.
 * - The cipher is AES-256-GCM, with a random IV of 96 bits for each value.
 * - The AES key is HKDF-SHA-256 of ENCRYPTION_KEY, with the salt `KEY_SALT` and the info `KEY_INFO`.
 * - The slot (the purpose and the row) is the additional data of AES-GCM. A value does not open in a
 *   different column or in a different row.
 */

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

const KEY_SALT = "asterra/encryption-key";
const KEY_INFO = "asterra secret at rest, AES-256-GCM";
const IV_BYTES = 12;
/** The tag of AES-GCM has 16 bytes, so a shorter ciphertext is not valid. */
const TAG_BYTES = 16;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The bindings that the helper reads. Each `Env` has them. */
export type SealEnv = Pick<Env, "ENCRYPTION_KEY">;

/** Why a sealed value did not open. `no_key`: ENCRYPTION_KEY is not set, or it is too short. */
export type OpenFailure = "no_key" | "failed";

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

/** The value of ENCRYPTION_KEY, or null when it is not set or has fewer than `ENCRYPTION_KEY_MIN_LENGTH` characters. */
function usableKey(env: SealEnv): string | null {
	const secret = env.ENCRYPTION_KEY;
	return secret && secret.length >= ENCRYPTION_KEY_MIN_LENGTH ? secret : null;
}

/**
 * The value of ENCRYPTION_KEY. Throws `unavailable` when it is not set or too short. A request that seals a
 * value only after a side effect calls `requireEncryptionKey` first.
 */
function requiredKey(env: SealEnv): string {
	const secret = usableKey(env);
	if (secret === null) {
		throw new OperationError(
			"unavailable",
			`Asterra saves no secret without the ENCRYPTION_KEY Worker secret. Set ENCRYPTION_KEY to a random value of ${ENCRYPTION_KEY_MIN_LENGTH} characters or more, then try again.`,
		);
	}
	return secret;
}

/** Throws `unavailable` when the Worker has no usable ENCRYPTION_KEY. Call it to stop a request before its side effects. */
export function requireEncryptionKey(env: SealEnv): void {
	requiredKey(env);
}

function base64UrlToBytes(text: string): Uint8Array {
	if (!/^[A-Za-z0-9_-]+$/.test(text)) throw new Error("not base64url");
	return base64ToBytes(text.replaceAll("-", "+").replaceAll("_", "/"));
}

/** The additional data. JSON keeps the two parts apart, whatever text they contain. */
function boundData(slot: SecretSlot): Uint8Array {
	return encoder.encode(JSON.stringify([slot.purpose, slot.row]));
}

/**
 * The sealed form of a secret, for storage. `slot` names the column and the row of the value. Use the same
 * slot to open it.
 *
 * Throws `unavailable` when ENCRYPTION_KEY is not set or too short: the Worker then writes no secret.
 */
export async function sealSecret(env: SealEnv, slot: SecretSlot, plaintext: string): Promise<string> {
	const key = await deriveKey(requiredKey(env));
	const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
	const ciphertext = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv, additionalData: boundData(slot) },
		key,
		encoder.encode(plaintext),
	);
	return `${base64UrlEncode(iv)}.${base64UrlEncode(new Uint8Array(ciphertext))}`;
}

/** `sealSecret` for a column that can be null. A null needs no ENCRYPTION_KEY. */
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
 * The plaintext of a stored secret. A value opens only with the ENCRYPTION_KEY and the slot of its seal.
 *
 * The function does not throw for a value that does not open. It writes one error line and gives the
 * reason. The caller then acts as if the secret is not set.
 */
export async function openSecret(env: SealEnv, slot: SecretSlot, stored: string): Promise<OpenedSecret> {
	const secret = usableKey(env);
	if (secret === null) return cannotOpen(slot, "no_key");
	try {
		const [ivText, ciphertextText, ...rest] = stored.split(".");
		if (!ivText || !ciphertextText || rest.length > 0) return cannotOpen(slot, "failed");
		const iv = base64UrlToBytes(ivText);
		const ciphertext = base64UrlToBytes(ciphertextText);
		if (iv.byteLength !== IV_BYTES || ciphertext.byteLength < TAG_BYTES) return cannotOpen(slot, "failed");
		const plaintext = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv, additionalData: boundData(slot) },
			await deriveKey(secret),
			ciphertext,
		);
		return { ok: true, value: decoder.decode(plaintext) };
	} catch {
		// A wrong ENCRYPTION_KEY, a wrong slot, a changed value and a value that is not sealed all fail here.
		return cannotOpen(slot, "failed");
	}
}

/** The plaintext of a stored secret, or null when the column is null or the value does not open. */
export async function openSecretOrNull(env: SealEnv, slot: SecretSlot, stored: string | null): Promise<string | null> {
	if (stored === null) return null;
	const opened = await openSecret(env, slot, stored);
	return opened.ok ? opened.value : null;
}

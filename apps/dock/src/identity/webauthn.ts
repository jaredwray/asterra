import { PASSKEY_ALGORITHMS } from "@asterra/contracts";
import { base64UrlEncode, base64UrlToBytes, sha256Hex } from "../platform/index.ts";

// The checks of WebAuthn (https://www.w3.org/TR/webauthn-3/) for passkeys: the answer of an authenticator to a new
// passkey and to a sign-in. No state is here: `passkeys.ts` has the challenges and the keys.
//
// Asterra asks for no attestation, so nothing proves the model of the authenticator. Thus the browser reads the
// public key (`getPublicKey()`), and the Worker needs no CBOR parser. A person who sends a different key saves
// only a key that signs in to their own account.

/** The answer did not pass a check. `message` is for the log, never for the person who signs in. */
export class PasskeyRefused extends Error {}

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_ATTESTED_CREDENTIAL = 0x40;

/** SHA-256 of the RP ID (32 bytes), the flags (1 byte) and the counter (4 bytes). */
const HEADER_BYTES = 37;
const AAGUID_BYTES = 16;
const RSA_MIN_BITS = 2048;
const P256_BYTES = 32;

function decode(text: string): Uint8Array {
	try {
		return base64UrlToBytes(text);
	} catch {
		throw new PasskeyRefused("a value is not base64url");
	}
}

/**
 * Checks the client data that the browser signed or sent, and returns its challenge. The browser writes `origin`,
 * so a page of a different site cannot use an answer here.
 */
export function readClientData(encoded: string, type: "webauthn.create" | "webauthn.get", origin: string): string {
	let data: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown } | null;
	try {
		data = JSON.parse(new TextDecoder().decode(decode(encoded)));
	} catch {
		throw new PasskeyRefused("the client data is not JSON");
	}
	if (data?.type !== type) throw new PasskeyRefused("wrong ceremony");
	if (data.origin !== origin) throw new PasskeyRefused("wrong origin");
	if (data.crossOrigin === true) throw new PasskeyRefused("made in a frame of a different site");
	if (typeof data.challenge !== "string" || data.challenge === "") throw new PasskeyRefused("no challenge");
	return data.challenge;
}

/**
 * Checks the authenticator data: it is for this host, and the authenticator verified the person with a biometric
 * or a PIN. The verification makes a passkey two factors, so a sign-in asks for no TOTP code.
 */
async function readAuthenticatorData(bytes: Uint8Array, rpId: string): Promise<{ flags: number; signCount: number }> {
	if (bytes.length < HEADER_BYTES) throw new PasskeyRefused("short authenticator data");
	const rpIdHash = [...bytes.subarray(0, 32)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	if (rpIdHash !== (await sha256Hex(rpId))) throw new PasskeyRefused("wrong host");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const flags = view.getUint8(32);
	if (!(flags & FLAG_USER_PRESENT)) throw new PasskeyRefused("no person was present");
	if (!(flags & FLAG_USER_VERIFIED)) throw new PasskeyRefused("the authenticator did not verify the person");
	return { flags, signCount: view.getUint32(33) };
}

/** Imports a public key, and refuses a key that does not have the type of its algorithm. */
async function importPublicKey(publicKey: string, algorithm: number): Promise<CryptoKey> {
	const spki = decode(publicKey);
	try {
		if (algorithm === -7) {
			return await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
		}
		if (algorithm === -257) {
			const key = await crypto.subtle.importKey("spki", spki, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
				"verify",
			]);
			const { modulusLength = 0 } = key.algorithm as { modulusLength?: number };
			if (modulusLength >= RSA_MIN_BITS) return key;
		}
	} catch {
		// The error below covers each key that the runtime does not read.
	}
	throw new PasskeyRefused("the public key does not match its algorithm");
}

/** The credential id in the authenticator data of a new passkey. */
function attestedCredentialId(bytes: Uint8Array): Uint8Array {
	const lengthAt = HEADER_BYTES + AAGUID_BYTES;
	if (bytes.length < lengthAt + 2) throw new PasskeyRefused("short authenticator data");
	const length = ((bytes[lengthAt] as number) << 8) | (bytes[lengthAt + 1] as number);
	const id = bytes.subarray(lengthAt + 2, lengthAt + 2 + length);
	if (id.length !== length) throw new PasskeyRefused("short authenticator data");
	return id;
}

/** The answer of an authenticator that made a passkey, each value in base64url. */
export interface NewPasskeyAnswer {
	credential_id: string;
	authenticator_data: string;
	public_key: string;
	algorithm: number;
}

/** Checks a new passkey, and returns its counter. Throws `PasskeyRefused`. The caller checks the client data. */
export async function verifyNewPasskey(answer: NewPasskeyAnswer, rpId: string): Promise<{ signCount: number }> {
	const bytes = decode(answer.authenticator_data);
	const { flags, signCount } = await readAuthenticatorData(bytes, rpId);
	if (!(flags & FLAG_ATTESTED_CREDENTIAL)) throw new PasskeyRefused("no credential in the authenticator data");
	// The text must be equal, not only the bytes: some bytes have more than one spelling in base64url.
	if (base64UrlEncode(attestedCredentialId(bytes)) !== answer.credential_id) {
		throw new PasskeyRefused("the credential id is a different one");
	}
	if (!PASSKEY_ALGORITHMS.some((algorithm) => algorithm === answer.algorithm)) {
		throw new PasskeyRefused("the algorithm is not accepted");
	}
	await importPublicKey(answer.public_key, answer.algorithm);
	return { signCount };
}

/**
 * The raw form (r and s, 32 bytes each) of an ECDSA signature in DER. WebAuthn sends DER, and WebCrypto takes the
 * raw form. Null for bytes that are not such a signature.
 */
function rawSignature(der: Uint8Array): Uint8Array | null {
	if (der[0] !== 0x30 || der[1] !== der.length - 2) return null;
	const raw = new Uint8Array(P256_BYTES * 2);
	let at = 2;
	for (let part = 0; part < 2; part++) {
		const length = der[at + 1];
		if (der[at] !== 0x02 || length === undefined || length === 0) return null;
		let value = der.subarray(at + 2, at + 2 + length);
		if (value.length !== length) return null;
		at += 2 + length;
		// DER adds a zero byte in front of a number whose first bit is 1.
		while (value.length > 1 && value[0] === 0) value = value.subarray(1);
		if (value.length > P256_BYTES) return null;
		raw.set(value, P256_BYTES * (part + 1) - value.length);
	}
	return at === der.length ? raw : null;
}

/** The answer of an authenticator to a sign-in, each value in base64url. */
export interface SignInAnswer {
	client_data_json: string;
	authenticator_data: string;
	signature: string;
}

/** Checks the signature of a sign-in, and returns the new counter. Throws `PasskeyRefused`. */
export async function verifySignIn(
	answer: SignInAnswer,
	key: { public_key: string; algorithm: number },
	rpId: string,
): Promise<{ signCount: number }> {
	const authenticatorData = decode(answer.authenticator_data);
	const { signCount } = await readAuthenticatorData(authenticatorData, rpId);
	const publicKey = await importPublicKey(key.public_key, key.algorithm);
	const clientDataHash = new Uint8Array(await crypto.subtle.digest("SHA-256", decode(answer.client_data_json)));
	const signed = new Uint8Array(authenticatorData.length + clientDataHash.length);
	signed.set(authenticatorData);
	signed.set(clientDataHash, authenticatorData.length);
	const given = decode(answer.signature);
	const signature = key.algorithm === -7 ? rawSignature(given) : given;
	const params = key.algorithm === -7 ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" };
	if (!signature || !(await crypto.subtle.verify(params, publicKey, signature, signed))) {
		throw new PasskeyRefused("wrong signature");
	}
	return { signCount };
}

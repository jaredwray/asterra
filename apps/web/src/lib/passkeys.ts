import type { InputOf, OutputOf, PasskeyKind, PasskeySignInInput, PasskeySignInOptions } from "@asterra/contracts";
import { base64UrlToBytes, bytesToBase64Url } from "./base64.ts";
import { nativeBridge } from "./nativeBridge.ts";

// The browser side of passkeys (WebAuthn). The server checks each answer (`apps/dock/src/identity/webauthn.ts`).

/**
 * True when this page can make and use passkeys. The Asterra app shows the page in a webview of the system, which
 * gives passkeys only to an app that the host names. So the app has no passkeys.
 */
export function passkeysAvailable(): boolean {
	return typeof PublicKeyCredential === "function" && nativeBridge() === null;
}

function encoded(buffer: ArrayBuffer): string {
	return bytesToBase64Url(new Uint8Array(buffer));
}

/**
 * Browsers use the first name when the person closes the dialog, and also when the time ends. The last one is for an
 * authenticator that cannot keep a passkey or cannot check the person.
 */
const NO_ANSWER = ["NotAllowedError", "AbortError", "ConstraintError"];

function gaveNoAnswer(error: unknown): boolean {
	return error instanceof DOMException && NO_ANSWER.includes(error.name);
}

interface AnswerLimits {
	/** The passkeys that the browser can use. Without them, it shows each passkey of this host. */
	credentialIds?: readonly string[];
	/** Closes the dialog of the browser. The answer is then null. */
	signal?: AbortSignal;
}

/** Shows the passkeys of this host. Returns null when the person selected none. */
export async function getPasskeyAnswer(
	options: PasskeySignInOptions,
	{ credentialIds = [], signal }: AnswerLimits = {},
): Promise<PasskeySignInInput | null> {
	let credential: Credential | null;
	try {
		credential = await navigator.credentials.get({
			...(signal ? { signal } : {}),
			publicKey: {
				challenge: base64UrlToBytes(options.challenge),
				rpId: options.rp_id,
				allowCredentials: credentialIds.map((id) => ({ type: "public-key", id: base64UrlToBytes(id) })),
				timeout: options.timeout_ms,
				userVerification: "required",
			},
		});
	} catch (error) {
		if (gaveNoAnswer(error)) return null;
		throw error;
	}
	if (!(credential instanceof PublicKeyCredential)) return null;
	const response = credential.response as AuthenticatorAssertionResponse;
	return {
		credential_id: encoded(credential.rawId),
		client_data_json: encoded(response.clientDataJSON),
		authenticator_data: encoded(response.authenticatorData),
		signature: encoded(response.signature),
		user_handle: response.userHandle?.byteLength ? encoded(response.userHandle) : null,
	};
}

/** The values of `account.add_passkey` without the name. */
type NewPasskey = Omit<InputOf<"account.add_passkey">, "name">;

/**
 * Makes a passkey. For `security_key`, the browser asks for a physical key and not for this device. Returns null when
 * the person closed the dialog, or when the key cannot check the person.
 */
export async function makePasskey(
	options: OutputOf<"account.create_passkey_options">,
	kind: PasskeyKind,
): Promise<NewPasskey | null> {
	const securityKey = kind === "security_key";
	let credential: Credential | null;
	try {
		credential = await navigator.credentials.create({
			publicKey: {
				challenge: base64UrlToBytes(options.challenge),
				rp: { id: options.rp_id, name: "Asterra" },
				user: {
					id: new TextEncoder().encode(options.user.id),
					name: options.user.name,
					displayName: options.user.display_name,
				},
				pubKeyCredParams: options.algorithms.map((alg) => ({ type: "public-key", alg })),
				excludeCredentials: options.exclude_credential_ids.map((id) => ({
					type: "public-key",
					id: base64UrlToBytes(id),
				})),
				// A passkey that the browser can list with no address, on a device that checks the person.
				authenticatorSelection: {
					residentKey: "required",
					userVerification: "required",
					...(securityKey ? { authenticatorAttachment: "cross-platform" } : {}),
				},
				// `cross-platform` includes a phone. The hint puts the security key first, in a browser that knows it.
				...(securityKey ? { hints: ["security-key"] } : {}),
				attestation: "none",
				timeout: options.timeout_ms,
			},
		});
	} catch (error) {
		if (gaveNoAnswer(error)) return null;
		// The device holds one of the excluded passkeys.
		if (error instanceof DOMException && error.name === "InvalidStateError") {
			throw new Error(
				securityKey
					? "This security key is already on your account."
					: "This device already has a passkey for your account.",
			);
		}
		throw error;
	}
	if (!(credential instanceof PublicKeyCredential)) return null;
	const response = credential.response as AuthenticatorAttestationResponse;
	const publicKey = response.getPublicKey();
	if (!publicKey) throw new Error("This device made a passkey of a type that Asterra does not accept.");
	return {
		credential_id: encoded(credential.rawId),
		client_data_json: encoded(response.clientDataJSON),
		authenticator_data: encoded(response.getAuthenticatorData()),
		public_key: encoded(publicKey),
		algorithm: response.getPublicKeyAlgorithm(),
		transports: response.getTransports(),
	};
}

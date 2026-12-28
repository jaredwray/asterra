import type { InputOf, OutputOf, PasskeySignInInput, PasskeySignInOptions } from "@asterra/contracts";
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

/** Browsers use this name when the person closes the dialog, and also when the time ends. */
function isCancelled(error: unknown): boolean {
	return error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError");
}

/** Shows the passkeys of this host. Returns null when the person selected none. */
export async function getPasskeyAnswer(options: PasskeySignInOptions): Promise<PasskeySignInInput | null> {
	let credential: Credential | null;
	try {
		credential = await navigator.credentials.get({
			publicKey: {
				challenge: base64UrlToBytes(options.challenge),
				rpId: options.rp_id,
				timeout: options.timeout_ms,
				userVerification: "required",
			},
		});
	} catch (error) {
		if (isCancelled(error)) return null;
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

/** Makes a passkey on this device or on a security key. Returns null when the person closed the dialog. */
export async function makePasskey(options: OutputOf<"account.create_passkey_options">): Promise<NewPasskey | null> {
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
				authenticatorSelection: { residentKey: "required", userVerification: "required" },
				attestation: "none",
				timeout: options.timeout_ms,
			},
		});
	} catch (error) {
		if (isCancelled(error)) return null;
		// The device holds one of the excluded passkeys.
		if (error instanceof DOMException && error.name === "InvalidStateError") {
			throw new Error("This device already has a passkey for your account.");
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
	};
}

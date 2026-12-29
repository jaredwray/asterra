import { prefixedId, Timestamp } from "./common.ts";
import { defineOperation } from "./operation.ts";
import { PASSWORD_MAX_LENGTH } from "./signin.ts";
import { z } from "./zod.ts";

// Passkeys (WebAuthn) of people. A person adds a passkey in a session, and then signs in with it in place of the
// password and the TOTP code. The management of passkeys is operations. The sign-in creates a credential, so it is
// a ceremony (`/auth/passkey/*`) and not an operation.

export const PASSKEY_LIMITS = {
	/** The passkeys of one person, at most. */
	perPerson: 20,
	nameChars: 60,
	/** A challenge works for this number of seconds. */
	challengeSeconds: 300,
	/** The browser waits this number of seconds for the person. It is shorter, so the answer arrives in time. */
	answerSeconds: 240,
	/** The sign-ins that one network can start in one minute. An owner or an admin sets the number. */
	startsPerMinute: { min: 5, max: 1000, default: 60 },
} as const;

/**
 * The COSE numbers of the signature algorithms that Asterra accepts: ES256 (each phone, password manager and
 * security key) and RS256 (an older Windows Hello).
 */
export const PASSKEY_ALGORITHMS = [-7, -257] as const;

/** Bytes as base64url without padding. `max` is the number of characters. */
function base64Url(max: number) {
	return z
		.string()
		.min(1)
		.max(max)
		.regex(/^[A-Za-z0-9_-]+$/, "must be base64url without padding");
}

/** The id that the authenticator gave to the passkey. WebAuthn permits at most 1,023 bytes. */
const CredentialId = base64Url(1364);
const ClientData = base64Url(2048);

/** The name that a person gives to a passkey: one line of text. */
export const PasskeyName = z
	.string()
	.trim()
	.min(1)
	.max(PASSKEY_LIMITS.nameChars)
	.refine((name) => !/\p{Cc}/u.test(name), "must not contain control characters");

/**
 * `security_key` is a physical key, for example on USB or NFC. `passkey` is on a computer, on a phone or in a
 * password manager. Both sign in the same way.
 */
export const PasskeyKind = z.enum(["passkey", "security_key"]);
export type PasskeyKind = z.infer<typeof PasskeyKind>;

export const Passkey = z.object({
	id: z.string(),
	name: z.string(),
	kind: PasskeyKind,
	created_at: Timestamp,
	/** The last sign-in with the passkey. Null before the first one. */
	last_used_at: Timestamp.nullable(),
});
export type Passkey = z.infer<typeof Passkey>;

/** The `200` response of `POST /auth/passkey/options`: the start of a sign-in with a passkey. The request has no body. */
export const PasskeySignInOptions = z.object({
	challenge: z.string(),
	/** The host that the passkeys belong to. */
	rp_id: z.string(),
	timeout_ms: z.number().int(),
});
export type PasskeySignInOptions = z.infer<typeof PasskeySignInOptions>;

/**
 * The body of `POST /auth/passkey`: the answer of the authenticator, each value in base64url. The passkey names the
 * person, so the body has no address. The `200` response is `SignInResult` with `signed_in`.
 */
export const PasskeySignInInput = z.strictObject({
	credential_id: CredentialId,
	client_data_json: ClientData,
	authenticator_data: base64Url(1024),
	signature: base64Url(1024),
	/** The id of the person that the passkey holds. Null when the authenticator did not send it. */
	user_handle: base64Url(128).nullable(),
});
export type PasskeySignInInput = z.input<typeof PasskeySignInInput>;

const FULL_CREDENTIAL =
	"The credential must hold every human scope, because a sign-in gives a session with every human scope.";

export const listPasskeys = defineOperation({
	name: "account.list_passkeys",
	summary: "List the passkeys of a person",
	description:
		"Lists the passkeys and the physical security keys (kind security_key) that a human signs in with: yours by default, oldest first. Owners and admins can list the passkeys of anyone except the owner.",
	http: { method: "GET", path: "/api/v1/account/passkeys" },
	scopes: ["account.keys"],
	callers: ["human"],
	annotations: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
	input: z.strictObject({ principal_id: prefixedId("prn").optional() }),
	output: z.object({ passkeys: z.array(Passkey) }),
	errors: ["not_found"],
});

export const createPasskeyOptions = defineOperation({
	name: "account.create_passkey_options",
	summary: "Start to add a passkey",
	description: [
		"Returns the values that a browser needs to make a passkey for yourself (navigator.credentials.create).",
		"Send the new passkey to account.add_passkey.",
		`The challenge works one time, for ${PASSKEY_LIMITS.challengeSeconds / 60} minutes, and only for the same browser session.`,
		`A person can have at most ${PASSKEY_LIMITS.perPerson} passkeys: more gets conflict.`,
		FULL_CREDENTIAL,
		"A browser session must also send current_password, when the person has a password. An API token does not need it.",
	].join(" "),
	http: { method: "POST", path: "/api/v1/account/passkeys/options" },
	scopes: ["account.keys"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: false, openWorld: false },
	input: z.strictObject({
		/** The password that the person signs in with now. Wrong guesses count toward the sign-in lock. */
		current_password: z.string().min(1).max(PASSWORD_MAX_LENGTH).optional(),
	}),
	output: z.object({
		challenge: z.string(),
		/** The host that the passkey belongs to. It works on this host only. */
		rp_id: z.string(),
		/** Your id, address and name. The authenticator keeps the UTF-8 bytes of the id as the user handle. */
		user: z.object({ id: z.string(), name: z.string(), display_name: z.string() }),
		/** The COSE numbers of the accepted algorithms, the preferred one first. */
		algorithms: z.array(z.number().int()),
		/** The credential ids of your passkeys. An authenticator that holds one of them makes no second passkey. */
		exclude_credential_ids: z.array(z.string()),
		timeout_ms: z.number().int(),
	}),
	errors: ["conflict"],
});

export const addPasskey = defineOperation({
	name: "account.add_passkey",
	summary: "Add a passkey",
	description: [
		"Saves a passkey that a browser made with the values of account.create_passkey_options. Each binary value is base64url without padding.",
		"A physical security key is a passkey too: send transports, so that the lists show it as a security key.",
		"The authenticator must check the person with a biometric or a PIN. A sign-in with the passkey then needs no password and no code.",
		"An unknown, used or expired challenge gets invalid. A passkey that an account already has gets conflict.",
		FULL_CREDENTIAL,
	].join(" "),
	http: { method: "POST", path: "/api/v1/account/passkeys" },
	scopes: ["account.keys"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: false, openWorld: false },
	input: z.strictObject({
		name: PasskeyName,
		credential_id: CredentialId,
		client_data_json: ClientData,
		/** `getAuthenticatorData()` of the response. */
		authenticator_data: base64Url(4096),
		/** `getPublicKey()` of the response: the SubjectPublicKeyInfo. */
		public_key: base64Url(2048),
		/** `getPublicKeyAlgorithm()` of the response: a COSE number from `algorithms`. */
		algorithm: z.number().int(),
		/** `getTransports()` of the response. It sets only the `kind`. */
		transports: z.array(z.string().max(32)).max(16).optional(),
	}),
	output: z.object({ passkey: Passkey }),
	errors: ["conflict"],
});

export const removePasskey = defineOperation({
	name: "account.remove_passkey",
	summary: "Remove a passkey",
	description: [
		"Removes a passkey of a person, for example after a lost device. It cannot sign in again.",
		"Owners and admins can remove a passkey of anyone except the owner.",
		"The change ends the other browser sessions of that person. The password and two-step verification stay.",
		FULL_CREDENTIAL,
	].join(" "),
	http: { method: "POST", path: "/api/v1/account/passkeys/{passkey_id}/remove" },
	scopes: ["account.keys"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
	input: z.strictObject({ passkey_id: prefixedId("pky") }),
	output: z.object({ removed: z.boolean() }),
	errors: ["not_found", "conflict"],
});

export const passkeyOperations = {
	"account.list_passkeys": listPasskeys,
	"account.create_passkey_options": createPasskeyOptions,
	"account.add_passkey": addPasskey,
	"account.remove_passkey": removePasskey,
} as const;

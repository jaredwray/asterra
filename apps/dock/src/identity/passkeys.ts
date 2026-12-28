import { PASSKEY_LIMITS, type Passkey, type PasskeyKind, type PasskeySignInInput } from "@asterra/contracts";
import { base64UrlToBytes, newId, randomToken, sha256Hex } from "../platform/index.ts";
import type { NewSession } from "./sessions.ts";
import { createSessionIf, getPrincipal, liveSession, type PrincipalRecord } from "./store.ts";
import { PasskeyRefused, readClientData, verifySignIn } from "./webauthn.ts";

// The passkeys of people, the challenges, and the sign-in with a passkey. `webauthn.ts` checks the answers of the
// authenticator.

/** The host that the passkeys of this instance belong to (the RP ID of WebAuthn). */
export function passkeyHost(origin: string): string {
	return new URL(origin).hostname;
}

/** How a browser reaches a physical security key, and how it reaches a computer, a phone or a password manager. */
const KEY_TRANSPORTS = ["usb", "nfc", "ble", "smart-card"];
const DEVICE_TRANSPORTS = ["internal", "hybrid"];

/** The kind that the lists show. The transports come from the browser with no proof, so no check uses the kind. */
export function passkeyKind(transports: readonly string[] = []): PasskeyKind {
	const has = (names: string[]) => transports.some((transport) => names.includes(transport));
	return has(KEY_TRANSPORTS) && !has(DEVICE_TRANSPORTS) ? "security_key" : "passkey";
}

/** Who can use a challenge: a sign-in (`null`), or the person and the session that start to add a passkey. */
type ChallengeOwner = { principalId: string; sessionHash: string | null } | null;

/** Makes a challenge that works one time, and deletes the expired ones. Only its SHA-256 is stored. */
export async function newChallenge(db: D1Database, owner: ChallengeOwner, nowMs = Date.now()): Promise<string> {
	const challenge = randomToken(32);
	await db.batch([
		db.prepare("DELETE FROM passkey_challenges WHERE expires_at <= ?").bind(new Date(nowMs).toISOString()),
		db
			.prepare(
				"INSERT INTO passkey_challenges (challenge_hash, principal_id, session_hash, expires_at) VALUES (?, ?, ?, ?)",
			)
			.bind(
				await sha256Hex(challenge),
				owner?.principalId ?? null,
				owner?.sessionHash ?? null,
				new Date(nowMs + PASSKEY_LIMITS.challengeSeconds * 1000).toISOString(),
			),
	]);
	return challenge;
}

/**
 * Deletes the challenge and returns true, only when it is live and has this owner. The delete comes before the
 * checks of the authenticator data and the signature, so two requests with one challenge never both pass.
 */
export async function useChallenge(
	db: D1Database,
	challenge: string,
	owner: ChallengeOwner,
	nowMs = Date.now(),
): Promise<boolean> {
	const result = await db
		.prepare(
			`DELETE FROM passkey_challenges WHERE challenge_hash = ? AND principal_id IS ? AND session_hash IS ?
			AND expires_at > ?`,
		)
		.bind(
			await sha256Hex(challenge),
			owner?.principalId ?? null,
			owner?.sessionHash ?? null,
			new Date(nowMs).toISOString(),
		)
		.run();
	return result.meta.changes === 1;
}

/** The passkeys of a person, oldest first. `credential_id` stays in the Worker, except for the start of a new one. */
export async function listPasskeys(
	db: D1Database,
	principalId: string,
): Promise<(Passkey & { credential_id: string })[]> {
	const { results } = await db
		.prepare(
			`SELECT id, name, kind, created_at, last_used_at, credential_id FROM passkeys WHERE principal_id = ?
			ORDER BY created_at, id`,
		)
		.bind(principalId)
		.all<Passkey & { credential_id: string }>();
	return results;
}

export async function passkeyOwner(db: D1Database, passkeyId: string): Promise<string | null> {
	return await db.prepare("SELECT principal_id FROM passkeys WHERE id = ?").bind(passkeyId).first("principal_id");
}

/**
 * Saves a passkey that passed its checks. Returns null, and saves nothing, when an account has the passkey, when
 * the person has `PASSKEY_LIMITS.perPerson` passkeys or is archived or deleted, or when `liveSessionHash` names a
 * session that ended.
 */
export async function insertPasskey(
	db: D1Database,
	principalId: string,
	passkey: {
		name: string;
		kind: PasskeyKind;
		credential_id: string;
		public_key: string;
		algorithm: number;
		signCount: number;
	},
	liveSessionHash: string | null,
): Promise<Passkey | null> {
	const row: Passkey = {
		id: newId("pky"),
		name: passkey.name,
		kind: passkey.kind,
		created_at: new Date().toISOString(),
		last_used_at: null,
	};
	const result = await db
		.prepare(
			`INSERT INTO passkeys (id, principal_id, credential_id, public_key, algorithm, sign_count, name, created_at, kind)
			SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?11
			WHERE EXISTS (SELECT 1 FROM principals WHERE id = ?2 AND kind = 'human' AND archived_at IS NULL
				AND deleted_at IS NULL)
			AND (SELECT COUNT(*) FROM passkeys WHERE principal_id = ?2) < ?9 AND ${liveSession(10)}
			ON CONFLICT (credential_id) DO NOTHING`,
		)
		.bind(
			row.id,
			principalId,
			passkey.credential_id,
			passkey.public_key,
			passkey.algorithm,
			passkey.signCount,
			row.name,
			row.created_at,
			PASSKEY_LIMITS.perPerson,
			liveSessionHash,
			row.kind,
		)
		.run();
	return result.meta.changes === 1 ? row : null;
}

/**
 * Removes a passkey, and ends the sessions of its person except `keepSessionHash`: a person who holds a lost device
 * must not keep a session. Returns false, and changes nothing, when the passkey is gone or when `liveSessionHash`
 * names a session that ended.
 */
export async function deletePasskey(
	db: D1Database,
	passkeyId: string,
	principalId: string,
	keepSessionHash: string | null,
	liveSessionHash: string | null,
): Promise<boolean> {
	// changes() in the second delete reads the count of the first, so a refused remove ends no session.
	const [removed] = await db.batch([
		db.prepare(`DELETE FROM passkeys WHERE id = ?1 AND ${liveSession(2)}`).bind(passkeyId, liveSessionHash),
		db
			.prepare("DELETE FROM sessions WHERE principal_id = ? AND token_hash IS NOT ? AND changes() = 1")
			.bind(principalId, keepSessionHash),
	]);
	return removed?.meta.changes === 1;
}

export type PasskeySignInOutcome =
	| { result: "signed_in"; principal: PrincipalRecord; session: NewSession }
	| { result: "refused"; principalId: string | null; reason: string };

interface StoredPasskey {
	id: string;
	principal_id: string;
	public_key: string;
	algorithm: number;
}

/**
 * Signs a person in with the answer of an authenticator. The passkey proves the device and, with a biometric or a
 * PIN, the person, so the sign-in asks for no password and no TOTP code. The lock after wrong passwords does not
 * apply: nobody can guess a signature.
 *
 * The write of the counter and the new session share one transaction. The write matches only while the passkey
 * exists, the counter went up, and the person is not archived or deleted. So a remove or an archive during the
 * check makes the sign-in fail. A counter that did not go up tells of a copy of the authenticator. An
 * authenticator without a counter always sends 0.
 */
export async function signInWithPasskey(
	db: D1Database,
	input: PasskeySignInInput,
	origin: string,
): Promise<PasskeySignInOutcome> {
	let passkey: StoredPasskey | null = null;
	try {
		const challenge = readClientData(input.client_data_json, "webauthn.get", origin);
		if (!(await useChallenge(db, challenge, null))) throw new PasskeyRefused("unknown or used challenge");
		passkey = await db
			.prepare("SELECT id, principal_id, public_key, algorithm FROM passkeys WHERE credential_id = ?")
			.bind(input.credential_id)
			.first<StoredPasskey>();
		if (!passkey) throw new PasskeyRefused("unknown passkey");
		if (input.user_handle !== null && !isHandleOf(input.user_handle, passkey.principal_id)) {
			throw new PasskeyRefused("the passkey names a different person");
		}
		const { signCount } = await verifySignIn(input, passkey, passkeyHost(origin));
		const guard = db
			.prepare(
				`UPDATE passkeys SET sign_count = ?1, last_used_at = ?2
				WHERE id = ?3 AND (sign_count < ?1 OR (sign_count = 0 AND ?1 = 0))
				AND EXISTS (SELECT 1 FROM principals WHERE id = passkeys.principal_id AND kind = 'human'
					AND archived_at IS NULL AND deleted_at IS NULL)`,
			)
			.bind(signCount, new Date().toISOString(), passkey.id);
		const session = await createSessionIf(db, passkey.principal_id, guard);
		const principal = session && (await getPrincipal(db, passkey.principal_id));
		if (!principal) throw new PasskeyRefused("archived, removed, or an old counter");
		return { result: "signed_in", principal, session };
	} catch (error) {
		if (!(error instanceof PasskeyRefused)) throw error;
		return { result: "refused", principalId: passkey?.principal_id ?? null, reason: error.message };
	}
}

/** True when the user handle holds the id of this person, as `account.create_passkey_options` gave it. */
function isHandleOf(userHandle: string, principalId: string): boolean {
	try {
		return new TextDecoder().decode(base64UrlToBytes(userHandle)) === principalId;
	} catch {
		return false;
	}
}

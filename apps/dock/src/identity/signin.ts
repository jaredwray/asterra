import { SIGN_IN_LOCK_MINUTES, SIGN_IN_MAX_FAILURES } from "@asterra/contracts";
import { openSecret, SEALED_PREFIX, sealSecret } from "../platform/index.ts";
import { verifyPassword } from "./password.ts";
import { createSessionIf, type PrincipalRecord, resolvePrimaryAddress, totpSecretSlot } from "./store.ts";
import { matchTotp } from "./totp.ts";

export type SignInOutcome =
	| {
			result: "signed_in";
			principal: PrincipalRecord;
			credential: "password" | "password_totp";
			/** The value of the new session cookie. */
			sessionToken: string;
	  }
	| { result: "totp_required"; principal: PrincipalRecord }
	| { result: "refused"; principalId: string | null; reason: string };

interface Attempt {
	password_hash: string | null;
	/** The TOTP secret as the directory stores it: sealed with ENCRYPTION_KEY, or plaintext. */
	totp_secret: string | null;
	totp_last_step: number | null;
}

/**
 * Counts one attempt before the compare, in one statement, so parallel guesses cannot go past the
 * limit. The attempt that reaches SIGN_IN_MAX_FAILURES locks sign-in for SIGN_IN_LOCK_MINUTES and
 * starts the count again. Returns null while the lock is on.
 */
async function reserveAttempt(db: D1Database, principalId: string, nowMs: number): Promise<Attempt | null> {
	const now = new Date(nowMs).toISOString();
	const lockedUntil = new Date(nowMs + SIGN_IN_LOCK_MINUTES * 60 * 1000).toISOString();
	return await db
		.prepare(
			`UPDATE principals SET
				sign_in_failures = CASE WHEN sign_in_failures + 1 >= ?1 THEN 0 ELSE sign_in_failures + 1 END,
				sign_in_locked_until = CASE WHEN sign_in_failures + 1 >= ?1 THEN ?2 ELSE NULL END
			WHERE id = ?3 AND kind = 'human' AND (sign_in_locked_until IS NULL OR sign_in_locked_until <= ?4)
			RETURNING password_hash, totp_secret, totp_last_step`,
		)
		.bind(SIGN_IN_MAX_FAILURES, lockedUntil, principalId, now)
		.first<Attempt>();
}

async function clearFailures(db: D1Database, principalId: string): Promise<void> {
	await db
		.prepare("UPDATE principals SET sign_in_failures = 0, sign_in_locked_until = NULL WHERE id = ?")
		.bind(principalId)
		.run();
}

/**
 * True when the password is the current password of a human. It counts an attempt and obeys the lock
 * like a sign-in, so a stolen session cannot guess the password without a limit.
 */
export async function confirmPassword(db: D1Database, principalId: string, password: string): Promise<boolean> {
	const attempt = await reserveAttempt(db, principalId, Date.now());
	if (!(await verifyPassword(password, attempt?.password_hash ?? null)) || !attempt) return false;
	await clearFailures(db, principalId);
	return true;
}

/**
 * Clears the failure count and creates the session in one transaction, only while the password hash and
 * the TOTP secret are still the ones that the attempt checked, and the person is not archived or deleted. A password change, or two-step
 * verification that turns on, during the check makes the sign-in fail, so no session outlives the
 * change. With a TOTP step, only a step after the last used one counts, so a parallel request with the
 * same code fails. `resealed` replaces the stored TOTP secret in the same write. Returns the session cookie
 * value, or null.
 */
function finishSignIn(
	db: D1Database,
	principalId: string,
	attempt: Attempt,
	step: number | null,
	resealed: string | null,
) {
	const guard = db
		.prepare(
			`UPDATE principals SET sign_in_failures = 0, sign_in_locked_until = NULL,
				totp_last_step = COALESCE(?1, totp_last_step), totp_secret = COALESCE(?5, totp_secret)
			WHERE id = ?2 AND password_hash = ?3 AND totp_secret IS ?4 AND archived_at IS NULL AND deleted_at IS NULL
			AND (?1 IS NULL OR totp_last_step IS NULL OR totp_last_step < ?1)`,
		)
		.bind(step, principalId, attempt.password_hash, attempt.totp_secret, resealed);
	return createSessionIf(db, principalId, guard);
}

/**
 * The TOTP secret in the current seal, when the stored form is older: plaintext from before ENCRYPTION_KEY,
 * or a value of version 1, which opens in each row. Null when the stored form stays: it is already current,
 * the Worker has no ENCRYPTION_KEY, or the key is too short. A sign-in never fails because of this step.
 */
async function resealTotp(env: Env, principalId: string, stored: string, secret: string): Promise<string | null> {
	if (stored.startsWith(SEALED_PREFIX)) return null;
	try {
		const sealed = await sealSecret(env, totpSecretSlot(principalId), secret);
		return sealed === stored ? null : sealed;
	} catch {
		return null;
	}
}

/**
 * Checks an address, a password and, when the person turned it on, a TOTP code.
 *
 * - An unknown address, an alias, an agent, an archived person, a person without a password, a wrong password,
 *   a wrong or used code and a lock all give `refused`. Each of them runs one password derivation.
 * - A correct password without a code, for a person with two-step verification, gives
 *   `totp_required` and no session.
 * - A success clears the failure count. A TOTP code works one time.
 * - A sealed TOTP secret that does not open gives `refused`. The person never signs in without the code.
 * - A sign-in with a code seals an older form of the TOTP secret again in the current seal (`resealTotp`).
 */
export async function signInWithPassword(
	env: Env,
	input: { address: string; password: string; totp_code?: string | undefined },
	nowMs = Date.now(),
): Promise<SignInOutcome> {
	const db = env.DIRECTORY;
	const principal = await resolvePrimaryAddress(db, input.address);
	if (principal?.kind !== "human") {
		await verifyPassword(input.password, null);
		return { result: "refused", principalId: null, reason: "unknown address" };
	}
	if (principal.archived_at !== null) {
		await verifyPassword(input.password, null);
		return { result: "refused", principalId: principal.id, reason: "archived" };
	}
	const attempt = await reserveAttempt(db, principal.id, nowMs);
	if (!attempt) {
		await verifyPassword(input.password, null);
		return { result: "refused", principalId: principal.id, reason: "locked" };
	}
	if (!(await verifyPassword(input.password, attempt.password_hash))) {
		return {
			result: "refused",
			principalId: principal.id,
			reason: attempt.password_hash ? "wrong password" : "no password",
		};
	}
	let step: number | null = null;
	let resealed: string | null = null;
	if (attempt.totp_secret) {
		if (input.totp_code === undefined) return { result: "totp_required", principal };
		const secret = await openSecret(env, totpSecretSlot(principal.id), attempt.totp_secret);
		if (!secret.ok) return { result: "refused", principalId: principal.id, reason: "totp secret unreadable" };
		step = await matchTotp(secret.value, input.totp_code, attempt.totp_last_step, nowMs);
		if (step === null) return { result: "refused", principalId: principal.id, reason: "wrong code" };
		resealed = await resealTotp(env, principal.id, attempt.totp_secret, secret.value);
	}
	const sessionToken = await finishSignIn(db, principal.id, attempt, step, resealed);
	if (!sessionToken) {
		return { result: "refused", principalId: principal.id, reason: "credentials changed or code used" };
	}
	return { result: "signed_in", principal, credential: step === null ? "password" : "password_totp", sessionToken };
}

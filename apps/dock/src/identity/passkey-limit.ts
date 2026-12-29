import { PASSKEY_LIMITS, type SignInSettings } from "@asterra/contracts";
import { clientNetwork, log, OperationError } from "../platform/index.ts";

// The rate limit of the start of a passkey sign-in. `POST /auth/passkey/options` needs no sign-in and writes one row, so
// the limit stops a flood before the write. The Workers rate limit counts: it stores no address, and writes nothing
// to D1. Its count is approximate, and each Cloudflare location has its own.

/**
 * The `limit` of the binding `PASSKEY_START_LIMIT` in wrangler.jsonc, which a deploy sets. An admin sets the real limit:
 * each start takes a part of the units (`startUnits`).
 */
export const PASSKEY_START_UNITS = 1_000_000;

/**
 * The units of one start. A start succeeds while the count is below `PASSKEY_START_UNITS`, so exactly `limit` starts
 * succeed. With fewer units, the round-up changes the number of starts of a high limit.
 */
export function startUnits(limit: number): number {
	return Math.ceil(PASSKEY_START_UNITS / limit);
}

interface Row {
	passkey_starts_per_minute: number;
}

/** Reads the setting. A missing row reads as the default. A failure of D1 throws. */
export async function readSignInSettings(db: D1Database): Promise<SignInSettings> {
	const row = await db.prepare("SELECT passkey_starts_per_minute FROM sign_in_settings WHERE id = 1").first<Row>();
	return { passkey_starts_per_minute: row?.passkey_starts_per_minute ?? PASSKEY_LIMITS.startsPerMinute.default };
}

/** Writes the setting, a whole value, so the last write wins. */
export async function updateSignInSettings(
	db: D1Database,
	change: SignInSettings,
	now: number,
): Promise<SignInSettings> {
	await db
		.prepare(
			`INSERT INTO sign_in_settings (id, passkey_starts_per_minute, updated_at) VALUES (1, ?1, ?2)
			ON CONFLICT (id) DO UPDATE SET passkey_starts_per_minute = ?1, updated_at = ?2`,
		)
		.bind(change.passkey_starts_per_minute, now)
		.run();
	return change;
}

/**
 * Counts one start for the network of the request, and refuses it above the limit. The host is in the key, because
 * the instances of one Cloudflare account share the counts. The limit is in the key too, so a change of the setting
 * starts a new count and applies at once.
 *
 * If the rate limit does not answer, the start goes on. The limit protects the storage. It does not prove who a person
 * is, so its failure must not stop the sign-in of each person.
 */
export async function countPasskeyStart(env: Env, request: Request, requestId: string): Promise<void> {
	const { passkey_starts_per_minute: limit } = await readSignInSettings(env.DIRECTORY);
	const network = clientNetwork(request.headers.get("cf-connecting-ip") ?? "");
	const { success } = await env.PASSKEY_START_LIMIT.limit({
		key: `${new URL(request.url).hostname} ${limit} ${network}`,
		delta: startUnits(limit),
	}).catch((error: unknown) => {
		log("error", "passkey sign-in limit did not answer", { requestId, error: String(error) });
		return { success: true };
	});
	if (!success) {
		log("info", "passkey sign-in limited", { requestId });
		throw new OperationError(
			"rate_limited",
			"Your network started too many passkey sign-ins. Wait one minute, or use your address and your password.",
		);
	}
}

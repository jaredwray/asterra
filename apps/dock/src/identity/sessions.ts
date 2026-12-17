import { SESSION_LIMITS, type SessionSettings } from "@asterra/contracts";
import type { MiddlewareHandler } from "hono";
import { log } from "../platform/index.ts";

// The lifetime of a browser session.
//
// - The idle limit: a session ends 30 days after its last use (`sessions.expires_at`). Each use moves the end.
// - The absolute limit: an owner or an admin can set a number of days (`session_settings.max_days`). A session
//   then ends that number of days after the sign-in (`sessions.created_at`), with each use.
// - A use is an HTTP request from this origin that `authenticate` accepts with the session cookie (`fromThisOrigin`).
//   The upgrade request of a socket is a use. A message on an open socket, a credential check and the delivery
//   of a notification are not a use.
// - The Worker writes the new end at most one time in a day for each session.

const DAY_MS = 24 * 60 * 60 * 1000;

/** A session ends after this time without use. */
const SESSION_TTL_SECONDS = SESSION_LIMITS.idleDays * 24 * 60 * 60;

/**
 * A use writes a new end only when the stored end is older than the new end by more than this time. One more
 * write moves the end to the absolute limit, when the new end is that limit.
 */
const RENEW_AFTER_MS = DAY_MS;

/** `__Host-` makes the browser refuse the cookie unless it is Secure, host-only and on path `/`. */
export const SESSION_COOKIE = "__Host-soldock_session";

export function sessionCookie(value: string, maxAge: number): string {
	return `${SESSION_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

/** The SQL of the time of D1 now, in the form that `toISOString` gives (ISO 8601 with milliseconds and `Z`). */
const SQL_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

/**
 * The SQL condition of a session that did not end. `now` is the time to compare with: the index `n` of a
 * parameter `?n` that holds the time of now as `toISOString` gives it, or an SQL expression of that time, such
 * as `SQL_NOW`. `table` is the name or the alias of `sessions` in the statement. The session is in its idle
 * limit, and in the absolute limit of the organization when there is one. `authenticate`, the credential check
 * and the cleanup use this one condition, so a lower limit ends a session for each of them at the same time.
 */
export function sessionLive(now: number | string, table = "sessions"): string {
	const time = typeof now === "number" ? `?${now}` : now;
	return `(${table}.expires_at > ${time} AND NOT EXISTS (
		SELECT 1 FROM session_settings st
		WHERE st.id = 1 AND st.max_days IS NOT NULL
			AND strftime('%Y-%m-%dT%H:%M:%fZ', ${table}.created_at, '+' || st.max_days || ' days') <= ${time}))`;
}

/** The scalar SQL of the absolute limit in days, or NULL. */
export const SESSION_MAX_DAYS_SQL = "(SELECT max_days FROM session_settings WHERE id = 1)";

/** The absolute limit of a session in milliseconds, or null when the organization has no limit. */
function absoluteEnd(createdAt: number, maxDays: number | null): number | null {
	return maxDays === null ? null : createdAt + maxDays * DAY_MS;
}

/**
 * The end of a session that somebody uses at `now`: the idle limit from now, but not later than the absolute
 * limit from the sign-in. All times are in milliseconds.
 */
export function sessionEnd(now: number, createdAt: number, maxDays: number | null): number {
	const idleEnd = now + SESSION_TTL_SECONDS * 1000;
	return Math.min(idleEnd, absoluteEnd(createdAt, maxDays) ?? idleEnd);
}

/**
 * The end of a session as its row has it: the stored idle end, or the absolute limit when that is earlier. A use
 * can move the idle end later, so the real end is never earlier than this time. `account.whoami` gives it.
 */
export function storedSessionEnd(use: Pick<SessionUse, "createdAt" | "expiresAt" | "maxDays">): number {
	const idleEnd = Date.parse(use.expiresAt);
	return Math.min(idleEnd, absoluteEnd(use.createdAt, use.maxDays) ?? idleEnd);
}

/** A new session: the value of its cookie, and the `Max-Age` of the cookie in seconds. */
export interface NewSession {
	token: string;
	maxAge: number;
}

/**
 * The end of a session that starts at `now`, as the text of `sessions.expires_at`, and the `Max-Age` of its
 * cookie. The two limits apply, so a new session never gets an end after the absolute limit.
 */
export async function newSessionEnd(db: D1Database, now: number): Promise<{ expiresAt: string; maxAge: number }> {
	const { max_days } = await readSessionSettings(db);
	const end = sessionEnd(now, now, max_days);
	return { expiresAt: new Date(end).toISOString(), maxAge: Math.ceil((end - now) / 1000) };
}

/** Reads the settings. A missing row reads as no limit. A failure of D1 throws. */
export async function readSessionSettings(db: D1Database): Promise<SessionSettings> {
	const row = await db
		.prepare("SELECT max_days FROM session_settings WHERE id = 1")
		.first<{ max_days: number | null }>();
	return { max_days: row?.max_days ?? null };
}

/**
 * Writes the absolute limit, a whole value, so the last write wins. Returns the settings after the write.
 *
 * The same transaction deletes each session that ended, two times:
 * 1. Before the write, with the limit that applies until now. A session that passed that limit after its
 *    last read still has its row. Without this delete, a higher limit or no limit brings that session back.
 * 2. After the write, with the new limit.
 *
 * The deletes use the time of D1 at the transaction, not a time that the Worker read before it. So a session
 * that passes the old limit between that read and the transaction does not stay.
 */
export async function updateSessionSettings(
	db: D1Database,
	change: SessionSettings,
	now: number,
): Promise<SessionSettings> {
	const ended = () => db.prepare(`DELETE FROM sessions WHERE NOT ${sessionLive(SQL_NOW)}`);
	const [, written] = await db.batch<{ max_days: number | null }>([
		ended(),
		db
			.prepare(
				`INSERT INTO session_settings (id, max_days, updated_at) VALUES (1, ?1, ?2)
				ON CONFLICT (id) DO UPDATE SET max_days = ?1, updated_at = ?2
				RETURNING max_days`,
			)
			.bind(change.max_days, now),
		ended(),
	]);
	return { max_days: written?.results[0]?.max_days ?? null };
}

/** What `authenticate` read of the session of a request. */
export interface SessionUse {
	/** The value of the cookie. */
	token: string;
	tokenHash: string;
	/** The sign-in time, in milliseconds. */
	createdAt: number;
	/** The stored end, as the row has it. The write of a new end matches this value. */
	expiresAt: string;
	/** The absolute limit of the organization in days, or null. */
	maxDays: number | null;
}

/** The session that authenticated each request. The entry goes when the request goes. */
const uses = new WeakMap<Request, SessionUse>();

/** Records that this request authenticated with a session. `renewSessions` decides if the use moves the end. */
export function noteSessionUse(request: Request, use: SessionUse): void {
	uses.set(request, use);
}

/**
 * A copy of the response with one more `Set-Cookie`. The headers of a response from a Durable Object cannot
 * change, and a copy that Hono makes loses the socket of an upgrade. So this copy names the socket.
 */
function withCookie(response: Response, cookie: string): Response {
	const headers = new Headers(response.headers);
	headers.append("set-cookie", cookie);
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
		webSocket: response.webSocket,
	});
}

/**
 * True when the browser tells that the request comes from this origin, so a page of a different site did not
 * make it. SameSite=Lax still sends the cookie with a link or an image of a different site.
 *
 * - With `Sec-Fetch-Site`: the value is `same-origin` (the web app) or `none` (the person opened the address).
 * - Without it (an old browser, or a client that is not a browser): the `Origin` header is this origin. A
 *   browser sends `Origin` with each change and with each socket upgrade.
 */
function fromThisOrigin(request: Request): boolean {
	const site = request.headers.get("sec-fetch-site");
	if (site !== null) return site === "same-origin" || site === "none";
	return request.headers.get("origin") === new URL(request.url).origin;
}

/**
 * The one place that renews a session. After the handler, when the request authenticated with a session and
 * came from this origin, and the stored end is more than one day older than the new end:
 *
 * 1. It writes the new end. The write matches the end that `authenticate` read, so two requests at the same
 *    time write one time, and a session that a sign-out or a new password deleted stays deleted.
 * 2. It sends the cookie again on this response, with the `Max-Age` of the new end.
 *
 * When the new end is the absolute limit, it writes also for a smaller step. If not, a session with a limit
 * of 31 days ends on day 30. After that write, the stored end is the limit, and no later use writes.
 *
 * The write completes before the response goes, because the cookie must not tell an end that the row does not
 * have. A failed write changes nothing: the request keeps its response, and a later request tries again.
 */
export function renewSessions(): MiddlewareHandler<{ Bindings: Env; Variables: { requestId: string } }> {
	return async (c, next) => {
		await next();
		const use = uses.get(c.req.raw);
		if (!use || !fromThisOrigin(c.req.raw)) return;
		const now = Date.now();
		const end = sessionEnd(now, use.createdAt, use.maxDays);
		const step = end - Date.parse(use.expiresAt);
		if (step <= 0) return;
		if (step <= RENEW_AFTER_MS && end !== absoluteEnd(use.createdAt, use.maxDays)) return;
		try {
			const written = await c.env.DIRECTORY.prepare(
				"UPDATE sessions SET expires_at = ?1 WHERE token_hash = ?2 AND expires_at = ?3",
			)
				.bind(new Date(end).toISOString(), use.tokenHash, use.expiresAt)
				.run();
			if (written.meta.changes !== 1) return;
		} catch (error) {
			log("error", "session renewal failed", {
				requestId: c.var.requestId,
				err: error instanceof Error ? (error.stack ?? error.message) : String(error),
			});
			return;
		}
		const renewed = withCookie(c.res, sessionCookie(use.token, Math.ceil((end - now) / 1000)));
		// Hono copies a response that replaces a different one. The empty value first prevents the copy.
		c.res = undefined;
		c.res = renewed;
	};
}

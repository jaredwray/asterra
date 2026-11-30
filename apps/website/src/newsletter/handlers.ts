// The newsletter API: double opt-in with stateless tokens. The routes in app/api/newsletter build the
// dependencies from the Worker env and call these functions. The tests call the same functions.
import { confirmationMail } from "./mail.ts";
import type { SubscriberDoc, SubscriberMirror } from "./mongo.ts";
import {
	CONFIRM_TTL_MS,
	MIN_SECRET_LENGTH,
	newId,
	signConfirm,
	signUnsubscribe,
	verifyConfirm,
	verifyUnsubscribe,
} from "./tokens.ts";
import { HONEYPOT_FIELD, normalizeEmail, parseSender } from "./validate.ts";

/** A pending address stays 30 days after its last confirmation mail. */
export const PENDING_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** One confirmation mail to an address in 10 minutes at most. */
export const RESEND_INTERVAL_MS = 10 * 60 * 1000;
/** Five confirmation mails to an address in total at most. */
export const MAX_SENDS_PER_ADDRESS = 5;
/** Confirmation mails to at most 200 addresses in 24 hours. This protects the quota and the sender reputation. */
export const MAX_SENDS_PER_DAY = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 4096;
const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export type NewsletterDeps = {
	db: D1Database;
	/** The copy of the list in MongoDB. It is off when the secret MONGODB_URI is not set. */
	mirror?: SubscriberMirror | undefined;
	email: Pick<SendEmail, "send">;
	limiter?: Pick<RateLimit, "limit"> | undefined;
	/** CRON_SECRET, the shared secret of the Worker. Without a secret of at least 32 characters, the newsletter is off. */
	secret?: string | undefined;
	turnstileSecret?: string | undefined;
	turnstileSiteKey?: string | undefined;
	/** The origin of the links in the mail. It never comes from the Host header. */
	siteUrl: string;
	/** NEWSLETTER_FROM: "Name <address>". */
	from: string;
	now: () => number;
	fetch: typeof fetch;
};

export type ErrorCode =
	| "invalid_request"
	| "invalid_email"
	| "challenge_failed"
	| "rate_limited"
	| "not_configured"
	| "mail_unavailable"
	| "invalid_link"
	| "expired_link"
	| "forbidden"
	| "unavailable";

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
	});
}

function error(code: ErrorCode, status: number): Response {
	return json({ error: code }, status);
}

/** A POST from a page of another site gets 403. A request with no Origin header (not from a browser) passes. */
function foreignOrigin(request: Request, siteUrl: string): boolean {
	const origin = request.headers.get("Origin");
	return origin !== null && origin !== new URL(siteUrl).origin;
}

/**
 * Reads the body as text. It returns null when the body is larger than MAX_BODY_BYTES. A declared
 * Content-Length is checked first. A body without one is counted while it streams, and the read stops at the
 * limit. So a large request never fills the memory of the Worker.
 */
async function readBodyText(request: Request): Promise<string | null> {
	const declared = Number(request.headers.get("Content-Length") ?? Number.NaN);
	if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
	if (!request.body) return "";
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > MAX_BODY_BYTES) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
	const text = await readBodyText(request);
	if (text === null) return null;
	try {
		const value: unknown = JSON.parse(text);
		return value !== null && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function hasSecret(deps: NewsletterDeps): deps is NewsletterDeps & { secret: string } {
	return typeof deps.secret === "string" && deps.secret.length >= MIN_SECRET_LENGTH;
}

function turnstileOn(deps: NewsletterDeps): boolean {
	return Boolean(deps.turnstileSecret && deps.turnstileSiteKey);
}

/**
 * Runs a handler and turns an unexpected failure (for example, D1 before the migration, or MongoDB that does not
 * answer) into 503. The log gets the message, never the request body.
 */
export async function guarded(run: () => Promise<Response>): Promise<Response> {
	try {
		return await run();
	} catch (cause) {
		console.error("newsletter: the request failed", cause instanceof Error ? cause.message : String(cause));
		return error("unavailable", 503);
	}
}

/**
 * The limit of one IP address: 5 requests in 60 seconds for each kind. A subscribe has its own count. A confirm and
 * an unsubscribe share one count: their links are bearer tokens, and an unsubscribe link has no expiry, so the
 * limit keeps a replay of a link from sending many changes to MongoDB.
 */
async function overLimit(request: Request, deps: NewsletterDeps, kind: "subscribe" | "link"): Promise<boolean> {
	if (!deps.limiter) return false;
	const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
	const { success } = await deps.limiter.limit({ key: kind === "subscribe" ? ip : `link:${ip}` });
	return !success;
}

/** GET /api/newsletter/config */
export function handleConfig(deps: NewsletterDeps): Response {
	return json({ turnstile_site_key: turnstileOn(deps) ? (deps.turnstileSiteKey ?? null) : null });
}

async function passesTurnstile(deps: NewsletterDeps, token: unknown): Promise<boolean> {
	if (typeof token !== "string" || token.length === 0 || token.length > 2048) return false;
	const form = new FormData();
	form.set("secret", deps.turnstileSecret ?? "");
	form.set("response", token);
	try {
		const response = await deps.fetch(TURNSTILE_VERIFY_URL, { method: "POST", body: form });
		if (!response.ok) return false;
		const result = (await response.json()) as { success?: unknown };
		return result.success === true;
	} catch {
		return false;
	}
}

type Row = {
	id: string;
	email: string;
	status: "pending" | "confirmed";
	created_at: number;
	confirmation_sent_at: number | null;
	confirmation_send_count: number;
	confirmed_at: number | null;
};

const ROW_COLUMNS = "id, email, status, created_at, confirmation_sent_at, confirmation_send_count, confirmed_at";

function toDoc(row: Row): SubscriberDoc {
	return {
		_id: row.id,
		email: row.email,
		status: row.status,
		created_at: new Date(row.created_at),
		confirmed_at: row.confirmed_at === null ? null : new Date(row.confirmed_at),
	};
}

/**
 * Writes the row to the copy in MongoDB. A failure stops the request with 503. Each write is the full row, so a
 * retry of the request repairs the copy.
 *
 * A different request can change the row while a write waits for MongoDB. So each write, also a corrective one, is
 * followed by a new read of the row. An unsubscribe removes the document before and after the row, so a row that is
 * gone means that the write can have come after the last removal: the document goes again. A row that changed (for
 * example, a confirm) is written again, and read again. A row changes state at most once (pending to confirmed), so
 * the loop ends in two rounds. A third change stops the request with 503.
 */
async function mirrorRow(deps: NewsletterDeps, row: Row): Promise<void> {
	const mirror = deps.mirror;
	if (!mirror) return;
	let written = row;
	for (let round = 0; round < 3; round++) {
		await mirror.put(toDoc(written));
		const now = await deps.db
			.prepare(`SELECT ${ROW_COLUMNS} FROM newsletter_subscribers WHERE id = ?`)
			.bind(row.id)
			.first<Row>();
		if (!now) {
			await mirror.remove([row.id]);
			return;
		}
		if (now.status === written.status && now.confirmed_at === written.confirmed_at) return;
		written = now;
	}
	throw new Error("the row changed during each write to MongoDB");
}

/** The number of addresses that got a confirmation mail in the last 24 hours. */
async function sentInLastDay(deps: NewsletterDeps, now: number): Promise<number> {
	const row = await deps.db
		.prepare("SELECT COUNT(*) AS count FROM newsletter_subscribers WHERE confirmation_sent_at > ?")
		.bind(now - DAY_MS)
		.first<{ count: number }>();
	return row?.count ?? 0;
}

/**
 * POST /api/newsletter/subscribe with { email, turnstile_token?, topic? }.
 * Each accepted request gets the same answer, { status: "pending" }, whatever the state of the address. So the
 * answer does not tell if an address is on the list.
 */
export async function handleSubscribe(request: Request, deps: NewsletterDeps): Promise<Response> {
	if (foreignOrigin(request, deps.siteUrl)) return error("forbidden", 403);
	if (!hasSecret(deps)) return error("not_configured", 503);

	// The limit comes before the body, so a refused request costs no read.
	if (await overLimit(request, deps, "subscribe")) return error("rate_limited", 429);

	const body = await readBody(request);
	if (!body) return error("invalid_request", 400);
	const pending = json({ status: "pending" });

	// The honeypot: people do not see the field, and bots fill it. A bot gets the normal answer and nothing else.
	if (typeof body[HONEYPOT_FIELD] === "string" && body[HONEYPOT_FIELD].length > 0) return pending;

	const email = normalizeEmail(body.email);
	if (!email) return error("invalid_email", 400);

	if (turnstileOn(deps) && !(await passesTurnstile(deps, body.turnstile_token))) {
		return error("challenge_failed", 400);
	}

	const now = deps.now();
	// A pending row stays 30 days after its last mail, so the link of that mail works for its full 48 hours.
	// The removal of the copy in MongoDB has the same order as an unsubscribe (see handleUnsubscribe).
	const stale = "status = 'pending' AND COALESCE(confirmation_sent_at, created_at) < ?";
	if (deps.mirror) {
		const { results } = await deps.db
			.prepare(`SELECT id FROM newsletter_subscribers WHERE ${stale}`)
			.bind(now - PENDING_TTL_MS)
			.all<{ id: string }>();
		await deps.mirror.remove(results.map((result) => result.id));
	}
	const { results: removed } = await deps.db
		.prepare(`DELETE FROM newsletter_subscribers WHERE ${stale} RETURNING id`)
		.bind(now - PENDING_TTL_MS)
		.all<{ id: string }>();
	await deps.mirror?.remove(removed.map((result) => result.id));

	// The daily cap comes before the state of the address. So at the cap, each address gets the same answer, and
	// the answer does not tell if an address is on the list.
	if ((await sentInLastDay(deps, now)) >= MAX_SENDS_PER_DAY) return error("mail_unavailable", 503);

	await deps.db
		.prepare(
			"INSERT INTO newsletter_subscribers (id, email, status, created_at) VALUES (?, ?, 'pending', ?) ON CONFLICT (email) DO NOTHING",
		)
		.bind(newId(), email, now)
		.run();
	const row = await deps.db
		.prepare(`SELECT ${ROW_COLUMNS} FROM newsletter_subscribers WHERE email = ?`)
		.bind(email)
		.first<Row>();
	if (!row) return pending;
	await mirrorRow(deps, row);
	if (row.status === "confirmed") return pending;
	if (row.confirmation_send_count >= MAX_SENDS_PER_ADDRESS) return pending;
	if (row.confirmation_sent_at !== null && now - row.confirmation_sent_at < RESEND_INTERVAL_MS) return pending;

	// Claim the send in one statement, so that two requests at the same time send one mail. The daily cap is
	// in the same statement, so requests for different addresses at the same time cannot pass it.
	const claim = await deps.db
		.prepare(
			`UPDATE newsletter_subscribers
			SET confirmation_sent_at = ?, confirmation_send_count = confirmation_send_count + 1
			WHERE id = ? AND status = 'pending' AND confirmation_send_count < ?
				AND (confirmation_sent_at IS NULL OR confirmation_sent_at <= ?)
				AND (SELECT COUNT(*) FROM newsletter_subscribers WHERE confirmation_sent_at > ?) < ?`,
		)
		.bind(now, row.id, MAX_SENDS_PER_ADDRESS, now - RESEND_INTERVAL_MS, now - DAY_MS, MAX_SENDS_PER_DAY)
		.run();
	if (claim.meta.changes !== 1) {
		// A different request took the claim of this address (the normal answer), or the last place under the cap.
		return (await sentInLastDay(deps, now)) >= MAX_SENDS_PER_DAY ? error("mail_unavailable", 503) : pending;
	}

	const exp = now + CONFIRM_TTL_MS;
	const confirmUrl = new URL("/newsletter/confirm", deps.siteUrl);
	confirmUrl.search = new URLSearchParams({
		id: row.id,
		exp: String(exp),
		t: await signConfirm(deps.secret, row.id, exp),
	}).toString();
	const unsubscribeUrl = new URL("/newsletter/unsubscribe", deps.siteUrl);
	unsubscribeUrl.search = new URLSearchParams({ id: row.id, t: await signUnsubscribe(deps.secret, row.id) }).toString();
	const mail = confirmationMail(confirmUrl.toString(), unsubscribeUrl.toString());

	try {
		await deps.email.send({ from: parseSender(deps.from), to: email, ...mail });
	} catch (cause) {
		// Give the claim back, so that a retry can send the mail.
		await deps.db
			.prepare(
				"UPDATE newsletter_subscribers SET confirmation_sent_at = ?, confirmation_send_count = confirmation_send_count - 1 WHERE id = ? AND confirmation_sent_at = ?",
			)
			.bind(row.confirmation_sent_at, row.id, now)
			.run();
		console.error("newsletter: the confirmation mail failed", cause instanceof Error ? cause.message : String(cause));
		return error("mail_unavailable", 503);
	}
	return pending;
}

const ID_PATTERN = /^[0-9a-f]{32}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** POST /api/newsletter/confirm with { id, exp, token }. A second confirm of the same address gets 200. */
export async function handleConfirm(request: Request, deps: NewsletterDeps): Promise<Response> {
	if (foreignOrigin(request, deps.siteUrl)) return error("forbidden", 403);
	if (!hasSecret(deps)) return error("not_configured", 503);
	if (await overLimit(request, deps, "link")) return error("rate_limited", 429);
	const body = await readBody(request);
	const id = body?.id;
	const exp = typeof body?.exp === "string" ? Number(body.exp) : body?.exp;
	const token = body?.token;
	if (
		typeof id !== "string" ||
		!ID_PATTERN.test(id) ||
		typeof exp !== "number" ||
		!Number.isSafeInteger(exp) ||
		typeof token !== "string" ||
		!TOKEN_PATTERN.test(token)
	) {
		return error("invalid_link", 400);
	}
	if (!(await verifyConfirm(deps.secret, id, exp, token))) return error("invalid_link", 400);
	if (exp < deps.now()) return error("expired_link", 410);
	const row = await deps.db
		.prepare(
			`UPDATE newsletter_subscribers SET status = 'confirmed', confirmed_at = COALESCE(confirmed_at, ?) WHERE id = ? RETURNING ${ROW_COLUMNS}`,
		)
		.bind(deps.now(), id)
		.first<Row>();
	// The row is gone: the address was removed, or the pending row was older than 30 days.
	if (!row) return error("invalid_link", 400);
	// A second confirm writes the copy again, so it also repairs a copy that a failure left pending.
	await mirrorRow(deps, row);
	return json({ status: "confirmed" });
}

/**
 * POST /api/newsletter/unsubscribe with { id, token }. It deletes the row and its copy in MongoDB, and it also
 * gets 200 when the row is gone.
 */
export async function handleUnsubscribe(request: Request, deps: NewsletterDeps): Promise<Response> {
	if (foreignOrigin(request, deps.siteUrl)) return error("forbidden", 403);
	if (!hasSecret(deps)) return error("not_configured", 503);
	if (await overLimit(request, deps, "link")) return error("rate_limited", 429);
	const body = await readBody(request);
	const id = body?.id;
	const token = body?.token;
	if (typeof id !== "string" || !ID_PATTERN.test(id) || typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
		return error("invalid_link", 400);
	}
	if (!(await verifyUnsubscribe(deps.secret, id, token))) return error("invalid_link", 400);
	// The copy goes first. If MongoDB fails, the row stays in D1, the reader gets 503, and a retry removes both.
	// The copy goes again after the row. A write of a different request that started before the delete then either
	// lands before this second removal, or reads the row again after it (mirrorRow), finds no row and removes the
	// document. So no order of the two requests leaves the address in MongoDB alone.
	await deps.mirror?.remove([id]);
	await deps.db.prepare("DELETE FROM newsletter_subscribers WHERE id = ?").bind(id).run();
	await deps.mirror?.remove([id]);
	return json({ status: "unsubscribed" });
}

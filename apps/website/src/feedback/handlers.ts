// Feedback from Asterra instances: the posts, the human check, the review by a maintainer and the votes. The
// routes in app/api/feedback build the dependencies from the Worker env and call these functions. The tests call
// the same functions.
//
// 1. An instance sends a post (POST /api/feedback/posts). The post is `unconfirmed`, and the answer has a link.
// 2. The person opens the link, passes Turnstile and sends the post for review. The post is `review`.
// 3. A maintainer publishes or hides the post with the admin API (a bearer token). A published post is public.
// 4. A visitor gets a voter token after Turnstile, and votes each published post up or down one time.
import { FeedbackPostInput } from "@asterra/contracts/feedback-post";
import { hmac, newId, sameString } from "../lib/crypto.ts";
import { clientIp, errorResponse, foreignOrigin, json, readJsonObject } from "../lib/http.ts";
import { verifyTurnstile } from "../lib/turnstile.ts";

/** A confirmation link works for 48 hours. A post that nobody confirms goes after that time. */
export const CONFIRM_TTL_MS = 48 * 60 * 60 * 1000;
/** Unconfirmed posts of one instance host in 24 hours, at most. */
export const MAX_UNCONFIRMED_PER_HOST = 20;
/** Unconfirmed posts in total, at most. This keeps the table small if many instances send at the same time. */
export const MAX_UNCONFIRMED_TOTAL = 1000;
/** The posts in one answer of the public list. */
export const LIST_LIMIT = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_SECRET_LENGTH = 32;
/** A post has at most 5000 characters of text, so 32 KiB is enough for each body. */
const MAX_POST_BYTES = 32 * 1024;
const MAX_BODY_BYTES = 4096;
/** The Turnstile actions of the two forms. A token of one form is not valid for the other. */
export const CONFIRM_ACTION = "feedback_confirm";
export const VOTER_ACTION = "feedback_voter";
/** The header of the voter token in the request of the public list. */
export const VOTER_HEADER = "X-Feedback-Voter";

export type FeedbackDeps = {
	db: D1Database;
	/** The limit of posts, links and voter tokens: one count for each key. */
	limiter?: Pick<RateLimit, "limit"> | undefined;
	/** The limit of votes for each IP address. */
	voteLimiter?: Pick<RateLimit, "limit"> | undefined;
	/** CRON_SECRET, the shared secret of the Worker. It signs the links and the voter tokens. */
	secret?: string | undefined;
	/** FEEDBACK_ADMIN_TOKEN: the bearer token of the admin API. */
	adminToken?: string | undefined;
	turnstileSecret?: string | undefined;
	turnstileSiteKey?: string | undefined;
	/** The origin of the confirmation links. It never comes from the Host header. */
	siteUrl: string;
	now: () => number;
	fetch: typeof fetch;
};

export type FeedbackErrorCode =
	| "invalid_request"
	| "invalid_link"
	| "expired_link"
	| "challenge_failed"
	| "invalid_voter"
	| "not_found"
	| "rate_limited"
	| "not_configured"
	| "unauthorized"
	| "forbidden"
	| "unavailable";

function error(code: FeedbackErrorCode, status: number): Response {
	return errorResponse(code, status);
}

type Ready = FeedbackDeps & { secret: string; turnstileSecret: string; turnstileSiteKey: string };

/** Feedback needs the shared secret and Turnstile. Without both, nobody can send a post or vote. */
function isReady(deps: FeedbackDeps): deps is Ready {
	return (
		typeof deps.secret === "string" &&
		deps.secret.length >= MIN_SECRET_LENGTH &&
		Boolean(deps.turnstileSecret) &&
		Boolean(deps.turnstileSiteKey)
	);
}

async function overLimit(limiter: Pick<RateLimit, "limit"> | undefined, key: string): Promise<boolean> {
	if (!limiter) return false;
	const { success } = await limiter.limit({ key });
	return !success;
}

/**
 * Runs a handler and turns an unexpected failure (for example, D1 before the migration) into 503. The log gets
 * the message, never the request body.
 */
export async function guarded(run: () => Promise<Response>): Promise<Response> {
	try {
		return await run();
	} catch (cause) {
		console.error("feedback: the request failed", cause instanceof Error ? cause.message : String(cause));
		return error("unavailable", 503);
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Rows and views

type Attachment = { kind: "image" | "video"; url: string };

type PostRow = {
	id: string;
	kind: "bug" | "idea";
	title: string;
	description: string;
	author_name: string | null;
	instance_host: string;
	report_id: string;
	app_version: string | null;
	page: string | null;
	user_agent: string | null;
	attachments: string;
	status: "unconfirmed" | "review" | "published" | "hidden";
	created_at: number;
	confirmed_at: number | null;
	published_at: number | null;
	up: number;
	down: number;
};

function attachmentsOf(row: PostRow): Attachment[] {
	try {
		const value: unknown = JSON.parse(row.attachments);
		return Array.isArray(value) ? (value as Attachment[]) : [];
	} catch {
		return [];
	}
}

const iso = (time: number | null) => (time === null ? null : new Date(time).toISOString());

/** The part of a post that each visitor can see. No host, no report id and no browser. */
function publicView(row: PostRow) {
	return {
		id: row.id,
		kind: row.kind,
		title: row.title,
		description: row.description,
		author_name: row.author_name,
		app_version: row.app_version,
		page: row.page,
		attachments: attachmentsOf(row),
		published_at: iso(row.published_at),
		up: row.up,
		down: row.down,
	};
}

/** The full post, for the maintainers. */
function adminView(row: PostRow) {
	return {
		...publicView(row),
		status: row.status,
		instance_host: row.instance_host,
		report_id: row.report_id,
		user_agent: row.user_agent,
		created_at: iso(row.created_at),
		confirmed_at: iso(row.confirmed_at),
	};
}

async function postById(db: D1Database, id: string): Promise<PostRow | null> {
	return await db.prepare("SELECT * FROM feedback_posts WHERE id = ?").bind(id).first<PostRow>();
}

const POST_ID = /^[0-9a-f]{32}$/;

// ---------------------------------------------------------------------------------------------------------------
// Tokens

function signConfirm(secret: string, id: string, exp: number): Promise<string> {
	return hmac(secret, `feedback-confirm:${id}:${exp}`);
}

async function confirmUrl(deps: Ready, id: string, exp: number): Promise<string> {
	const params = new URLSearchParams({ id, exp: String(exp), t: await signConfirm(deps.secret, id, exp) });
	return `${new URL(deps.siteUrl).origin}/feedback/confirm?${params.toString()}`;
}

function signVoter(secret: string, voterId: string): Promise<string> {
	return hmac(secret, `feedback-voter:${voterId}`);
}

/** The voter id of a valid voter token, else null. A token is `<voter id>.<signature>`, with no expiry. */
async function voterOf(deps: Ready, token: unknown): Promise<string | null> {
	if (typeof token !== "string" || token.length > 200) return null;
	const [voterId, signature, extra] = token.split(".");
	if (!voterId || !signature || extra !== undefined || !POST_ID.test(voterId)) return null;
	return sameString(await signVoter(deps.secret, voterId), signature) ? voterId : null;
}

type LinkCheck = { row: PostRow } | { response: Response };

/** Checks the id, the expiry and the token of a confirmation link, and reads its post. */
async function checkLink(deps: Ready, body: Record<string, unknown>): Promise<LinkCheck> {
	const { id, t: token } = body;
	const exp = typeof body.exp === "string" ? Number(body.exp) : body.exp;
	if (typeof id !== "string" || !POST_ID.test(id) || typeof token !== "string" || typeof exp !== "number") {
		return { response: error("invalid_link", 400) };
	}
	if (!Number.isSafeInteger(exp) || !sameString(await signConfirm(deps.secret, id, exp), token)) {
		return { response: error("invalid_link", 400) };
	}
	const row = await postById(deps.db, id);
	if (!row)
		return { response: error(exp < deps.now() ? "expired_link" : "invalid_link", exp < deps.now() ? 410 : 400) };
	// After the human check, the link keeps working, so the person can see the state of the post.
	if (row.status === "unconfirmed" && exp < deps.now()) return { response: error("expired_link", 410) };
	return { row };
}

/** The state of a post as the person who sent it sees it. A hidden post shows as `review`. */
function senderStatus(row: PostRow): "unconfirmed" | "review" | "published" {
	if (row.status === "published") return "published";
	return row.status === "unconfirmed" ? "unconfirmed" : "review";
}

// ---------------------------------------------------------------------------------------------------------------
// Handlers

/** GET /api/feedback/config */
export function handleConfig(deps: FeedbackDeps): Response {
	const ready = isReady(deps);
	return json({ enabled: ready, turnstile_site_key: ready ? deps.turnstileSiteKey : null });
}

/** Removes the posts that nobody confirmed in time, and their votes (there are none). */
async function pruneUnconfirmed(deps: FeedbackDeps): Promise<void> {
	await deps.db
		.prepare("DELETE FROM feedback_posts WHERE status = 'unconfirmed' AND created_at < ?")
		.bind(deps.now() - CONFIRM_TTL_MS)
		.run();
}

/**
 * POST /api/feedback/posts: a new post from an instance. The same host and report id give the same post and a new
 * link, so an instance can try again after an error. The content of the first request stays.
 */
export async function handleCreatePost(request: Request, deps: FeedbackDeps): Promise<Response> {
	if (foreignOrigin(request, deps.siteUrl)) return error("forbidden", 403);
	if (!isReady(deps)) return error("not_configured", 503);
	const body = await readJsonObject(request, MAX_POST_BYTES);
	if (!body) return error("invalid_request", 400);
	const parsed = FeedbackPostInput.safeParse(body);
	if (!parsed.success) return error("invalid_request", 400);
	const post = parsed.data;
	// Workers of many instances can share an IP address, so the key is the host that the post names.
	if (await overLimit(deps.limiter, `post:${post.instance.host}`)) return error("rate_limited", 429);
	await pruneUnconfirmed(deps);
	const now = deps.now();
	const exp = now + CONFIRM_TTL_MS;
	const existing = await deps.db
		.prepare("SELECT id, status, created_at FROM feedback_posts WHERE instance_host = ? AND report_id = ?")
		.bind(post.instance.host, post.instance.report_id)
		.first<{ id: string; status: PostRow["status"]; created_at: number }>();
	if (existing) {
		// A try again does not make the time of the check longer: the cleanup counts from created_at.
		const until = existing.status === "unconfirmed" ? existing.created_at + CONFIRM_TTL_MS : exp;
		return json({
			post_id: existing.id,
			confirm_url: await confirmUrl(deps, existing.id, until),
			expires_at: iso(until),
		});
	}
	const id = newId();
	// The limits are conditions of the statement that writes the row, so requests at the same time cannot pass them.
	const inserted = await deps.db
		.prepare(
			`INSERT INTO feedback_posts
			(id, kind, title, description, author_name, instance_host, report_id, app_version, page, user_agent, attachments, status, created_at)
			SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unconfirmed', ?
			WHERE (SELECT COUNT(*) FROM feedback_posts WHERE status = 'unconfirmed' AND instance_host = ? AND created_at > ?) < ?
			AND (SELECT COUNT(*) FROM feedback_posts WHERE status = 'unconfirmed') < ?
			ON CONFLICT DO NOTHING`,
		)
		.bind(
			...[id, post.kind, post.title, post.description, post.author_name],
			...[post.instance.host, post.instance.report_id],
			...[post.context.app_version || null, post.context.page ?? null, post.context.user_agent || null],
			...[JSON.stringify(post.attachments), now],
			...[post.instance.host, now - DAY_MS, MAX_UNCONFIRMED_PER_HOST, MAX_UNCONFIRMED_TOTAL],
		)
		.run();
	if ((inserted.meta.changes ?? 0) === 0) {
		// A request with the same host and report id at the same time wrote its row first.
		const raced = await deps.db
			.prepare("SELECT id FROM feedback_posts WHERE instance_host = ? AND report_id = ?")
			.bind(post.instance.host, post.instance.report_id)
			.first<{ id: string }>();
		if (!raced) return error("rate_limited", 429);
		return json({ post_id: raced.id, confirm_url: await confirmUrl(deps, raced.id, exp), expires_at: iso(exp) });
	}
	return json({ post_id: id, confirm_url: await confirmUrl(deps, id, exp), expires_at: iso(exp) }, 201);
}

/** POST /api/feedback/preview: the post of a confirmation link, so the person sees it before the check. */
export async function handlePreview(request: Request, deps: FeedbackDeps): Promise<Response> {
	if (foreignOrigin(request, deps.siteUrl)) return error("forbidden", 403);
	if (!isReady(deps)) return error("not_configured", 503);
	if (await overLimit(deps.limiter, `link:${clientIp(request)}`)) return error("rate_limited", 429);
	const body = await readJsonObject(request, MAX_BODY_BYTES);
	if (!body) return error("invalid_link", 400);
	const checked = await checkLink(deps, body);
	if ("response" in checked) return checked.response;
	return json({ status: senderStatus(checked.row), post: publicView(checked.row) });
}

/** POST /api/feedback/confirm: the human check. The post then waits for a maintainer. */
export async function handleConfirm(request: Request, deps: FeedbackDeps): Promise<Response> {
	if (foreignOrigin(request, deps.siteUrl)) return error("forbidden", 403);
	if (!isReady(deps)) return error("not_configured", 503);
	if (await overLimit(deps.limiter, `link:${clientIp(request)}`)) return error("rate_limited", 429);
	const body = await readJsonObject(request, MAX_BODY_BYTES);
	if (!body) return error("invalid_link", 400);
	const checked = await checkLink(deps, body);
	if ("response" in checked) return checked.response;
	if (checked.row.status !== "unconfirmed") return json({ status: senderStatus(checked.row) });
	if (!(await verifyTurnstile(deps.fetch, deps.turnstileSecret, body.turnstile_token, CONFIRM_ACTION))) {
		return error("challenge_failed", 400);
	}
	await deps.db
		.prepare("UPDATE feedback_posts SET status = 'review', confirmed_at = ? WHERE id = ? AND status = 'unconfirmed'")
		.bind(deps.now(), checked.row.id)
		.run();
	return json({ status: "review" });
}

/** GET /api/feedback/posts?kind=bug|idea&sort=top|new: the published posts, and the votes of the voter. */
export async function handleListPosts(request: Request, deps: FeedbackDeps): Promise<Response> {
	const query = new URL(request.url).searchParams;
	const kind = query.get("kind");
	const sort = query.get("sort") ?? "top";
	if ((kind !== null && kind !== "bug" && kind !== "idea") || (sort !== "top" && sort !== "new")) {
		return error("invalid_request", 400);
	}
	const order = sort === "top" ? "(p.up - p.down) DESC, p.published_at DESC" : "p.published_at DESC";
	const filter = kind === null ? "" : "AND p.kind = ?";
	const voterId = isReady(deps) ? await voterOf(deps, request.headers.get(VOTER_HEADER)) : null;
	// A join finds the votes of the voter, so the query has at most two parameters. D1 allows 100 in one query.
	const { results } = await deps.db
		.prepare(
			`SELECT p.*, COALESCE(v.value, 0) AS my_vote FROM feedback_posts p
			LEFT JOIN feedback_votes v ON v.post_id = p.id AND v.voter_id = ?
			WHERE p.status = 'published' ${filter} ORDER BY ${order}, p.id LIMIT ${LIST_LIMIT}`,
		)
		.bind(voterId ?? "", ...(kind === null ? [] : [kind]))
		.all<PostRow & { my_vote: number }>();
	return json({
		voting: isReady(deps),
		turnstile_site_key: isReady(deps) ? deps.turnstileSiteKey : null,
		posts: results.map((row) => ({ ...publicView(row), my_vote: row.my_vote })),
	});
}

/** POST /api/feedback/voter: a voter token after the human check. The browser keeps it in localStorage. */
export async function handleVoter(request: Request, deps: FeedbackDeps): Promise<Response> {
	if (foreignOrigin(request, deps.siteUrl)) return error("forbidden", 403);
	if (!isReady(deps)) return error("not_configured", 503);
	if (await overLimit(deps.limiter, `voter:${clientIp(request)}`)) return error("rate_limited", 429);
	const body = await readJsonObject(request, MAX_BODY_BYTES);
	if (!body) return error("invalid_request", 400);
	if (!(await verifyTurnstile(deps.fetch, deps.turnstileSecret, body.turnstile_token, VOTER_ACTION))) {
		return error("challenge_failed", 400);
	}
	const voterId = newId();
	return json({ voter_token: `${voterId}.${await signVoter(deps.secret, voterId)}` });
}

/** POST /api/feedback/vote: `{ post_id, value: 1 | -1 | 0, voter_token }`. 0 removes the vote. */
export async function handleVote(request: Request, deps: FeedbackDeps): Promise<Response> {
	if (foreignOrigin(request, deps.siteUrl)) return error("forbidden", 403);
	if (!isReady(deps)) return error("not_configured", 503);
	if (await overLimit(deps.voteLimiter, `vote:${clientIp(request)}`)) return error("rate_limited", 429);
	const body = await readJsonObject(request, MAX_BODY_BYTES);
	if (!body) return error("invalid_request", 400);
	const { post_id: postId, value } = body;
	if (typeof postId !== "string" || !POST_ID.test(postId) || (value !== 1 && value !== -1 && value !== 0)) {
		return error("invalid_request", 400);
	}
	const voterId = await voterOf(deps, body.voter_token);
	if (!voterId) return error("invalid_voter", 401);
	const db = deps.db;
	const write =
		value === 0
			? db
					.prepare(
						`DELETE FROM feedback_votes WHERE post_id = ? AND voter_id = ?
						AND EXISTS (SELECT 1 FROM feedback_posts WHERE id = ? AND status = 'published')`,
					)
					.bind(postId, voterId, postId)
			: db
					.prepare(
						`INSERT INTO feedback_votes (post_id, voter_id, value, created_at)
						SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM feedback_posts WHERE id = ? AND status = 'published')
						ON CONFLICT (post_id, voter_id) DO UPDATE SET value = excluded.value`,
					)
					.bind(postId, voterId, value, deps.now(), postId);
	// The counts come again from the votes in the same transaction, so two votes at the same time cannot make
	// them wrong.
	const recount = db
		.prepare(
			`UPDATE feedback_posts SET
			up = (SELECT COUNT(*) FROM feedback_votes WHERE post_id = ?1 AND value = 1),
			down = (SELECT COUNT(*) FROM feedback_votes WHERE post_id = ?1 AND value = -1)
			WHERE id = ?1 AND status = 'published'`,
		)
		.bind(postId);
	const [, counted] = await db.batch([write, recount]);
	if ((counted?.meta.changes ?? 0) === 0) return error("not_found", 404);
	const row = await db
		.prepare("SELECT up, down FROM feedback_posts WHERE id = ?")
		.bind(postId)
		.first<{ up: number; down: number }>();
	return json({ up: row?.up ?? 0, down: row?.down ?? 0, my_vote: value });
}

// ---------------------------------------------------------------------------------------------------------------
// The admin API of the maintainers

type AdminCheck = { ok: true } | { ok: false; response: Response };

/** The bearer token must equal FEEDBACK_ADMIN_TOKEN. Without the secret, the admin API is off. */
function checkAdmin(request: Request, deps: FeedbackDeps): AdminCheck {
	if (!deps.adminToken || deps.adminToken.length < MIN_SECRET_LENGTH) {
		return { ok: false, response: error("not_configured", 503) };
	}
	const header = request.headers.get("Authorization") ?? "";
	const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
	if (!sameString(token, deps.adminToken)) return { ok: false, response: error("unauthorized", 401) };
	return { ok: true };
}

const ADMIN_STATUSES = new Set(["unconfirmed", "review", "published", "hidden"]);

/** GET /api/feedback/admin/posts?status=review: the posts in one state, oldest first, with all their facts. */
export async function handleAdminList(request: Request, deps: FeedbackDeps): Promise<Response> {
	const admin = checkAdmin(request, deps);
	if (!admin.ok) return admin.response;
	const status = new URL(request.url).searchParams.get("status") ?? "review";
	if (!ADMIN_STATUSES.has(status)) return error("invalid_request", 400);
	const { results } = await deps.db
		.prepare(`SELECT * FROM feedback_posts WHERE status = ? ORDER BY created_at, id LIMIT ${LIST_LIMIT}`)
		.bind(status)
		.all<PostRow>();
	return json({ posts: results.map(adminView) });
}

/** POST /api/feedback/admin/posts/{id}: `{ action: "publish" | "hide" | "delete" }`. */
export async function handleAdminAction(request: Request, deps: FeedbackDeps, id: string): Promise<Response> {
	const admin = checkAdmin(request, deps);
	if (!admin.ok) return admin.response;
	if (!POST_ID.test(id)) return error("not_found", 404);
	const body = await readJsonObject(request, MAX_BODY_BYTES);
	const action = body?.action;
	if (action !== "publish" && action !== "hide" && action !== "delete") return error("invalid_request", 400);
	const db = deps.db;
	if (action === "delete") {
		const [, removed] = await db.batch([
			db.prepare("DELETE FROM feedback_votes WHERE post_id = ?").bind(id),
			db.prepare("DELETE FROM feedback_posts WHERE id = ?").bind(id),
		]);
		return (removed?.meta.changes ?? 0) === 0 ? error("not_found", 404) : json({ status: "deleted" });
	}
	// A post that nobody confirmed did not pass the human check, so a maintainer cannot publish it.
	const changed =
		action === "publish"
			? await db
					.prepare(
						"UPDATE feedback_posts SET status = 'published', published_at = COALESCE(published_at, ?) WHERE id = ? AND status IN ('review', 'hidden', 'published')",
					)
					.bind(deps.now(), id)
					.run()
			: await db
					.prepare(
						"UPDATE feedback_posts SET status = 'hidden' WHERE id = ? AND status IN ('review', 'hidden', 'published')",
					)
					.bind(id)
					.run();
	if ((changed.meta.changes ?? 0) === 0) {
		return (await postById(db, id)) ? error("invalid_request", 400) : error("not_found", 404);
	}
	return json({ status: action === "publish" ? "published" : "hidden" });
}

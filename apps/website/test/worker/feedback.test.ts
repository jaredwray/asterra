import { env } from "cloudflare:workers";
import { buildFeedbackPost, type FeedbackPostFacts } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import {
	CONFIRM_ACTION,
	CONFIRM_TTL_MS,
	type FeedbackDeps,
	handleAdminAction,
	handleAdminList,
	handleConfirm,
	handleCreatePost,
	handleListPosts,
	handlePreview,
	handleVote,
	handleVoter,
	MAX_UNCONFIRMED_PER_HOST,
	VOTER_ACTION,
	VOTER_HEADER,
} from "../../src/feedback/handlers.ts";

// Feedback from instances: a post becomes public only after a human check on the site and the approval of a
// maintainer. Each voter votes one time on each post, and the public view never shows the instance facts.

const db = (env as unknown as { DB: D1Database }).DB;
const SITE = "https://site.test";
const SECRET = "test-cron-secret-0123456789abcdef";
const ADMIN = "test-admin-token-0123456789abcdef";
const START = Date.UTC(2026, 11, 1, 12);
const HOST = "dock.example.com";
const ATTACHMENT = `https://${HOST}/dl/feedback/fba_01JD3V0Y9XG8Q2W4E6R8T0Y2V4/${"t".repeat(43)}`;

/** Turnstile accepts a token of the form `pass:<action>`, and gives that action back. */
function setup(overrides: Partial<FeedbackDeps> = {}) {
	let now = START;
	const deps: FeedbackDeps = {
		db,
		secret: SECRET,
		adminToken: ADMIN,
		turnstileSecret: "turnstile-secret",
		turnstileSiteKey: "turnstile-site-key",
		siteUrl: SITE,
		now: () => now,
		fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
			const token = String((init?.body as FormData | undefined)?.get("response") ?? "");
			const [verdict, action] = token.split(":");
			return Response.json({ success: verdict === "pass", action });
		}) as typeof fetch,
		...overrides,
	};
	return {
		deps,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

let reportCounter = 0;
function facts(patch: Partial<FeedbackPostFacts> = {}): FeedbackPostFacts {
	reportCounter++;
	return {
		kind: "idea",
		title: "Dark mode for Sheets",
		description: "Please add it.",
		author_name: "Ada Lovelace",
		host: HOST,
		report_id: `fbr_01JD3V0Y9XG8Q2W4E6R8T${String(reportCounter).padStart(5, "0")}`,
		context: { app_version: "0.0.0", page: "sheets", user_agent: "Test Browser" },
		attachments: [{ kind: "image", url: ATTACHMENT }],
		...patch,
	};
}

function request(path: string, body?: unknown, headers: Record<string, string> = {}): Request {
	return new Request(`${SITE}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: { "Content-Type": "application/json", ...headers },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

/** An instance sends a post. The Worker of an instance sends no Origin header. */
async function send(deps: FeedbackDeps, post: unknown = buildFeedbackPost(facts())) {
	const response = await handleCreatePost(request("/api/feedback/posts", post), deps);
	return { status: response.status, body: (await response.json()) as Record<string, string> };
}

function linkOf(confirmUrl: string) {
	const url = new URL(confirmUrl);
	return {
		id: url.searchParams.get("id") ?? "",
		exp: url.searchParams.get("exp") ?? "",
		t: url.searchParams.get("t") ?? "",
	};
}

const fromSite = { Origin: SITE };

async function confirm(deps: FeedbackDeps, link: ReturnType<typeof linkOf>, token = `pass:${CONFIRM_ACTION}`) {
	return await handleConfirm(request("/api/feedback/confirm", { ...link, turnstile_token: token }, fromSite), deps);
}

const admin = (deps: FeedbackDeps, id: string, action: string, token = ADMIN) =>
	handleAdminAction(
		request(`/api/feedback/admin/posts/${id}`, { action }, { Authorization: `Bearer ${token}` }),
		deps,
		id,
	);

async function list(deps: FeedbackDeps, query = "", voter?: string) {
	const response = await handleListPosts(
		request(`/api/feedback/posts${query}`, undefined, voter ? { [VOTER_HEADER]: voter } : {}),
		deps,
	);
	return (await response.json()) as { voting: boolean; posts: Record<string, unknown>[] };
}

/** A post that passed the human check and that a maintainer published. */
async function published(deps: FeedbackDeps, patch: Partial<FeedbackPostFacts> = {}): Promise<string> {
	const sent = await send(deps, buildFeedbackPost(facts(patch)));
	await confirm(deps, linkOf(sent.body.confirm_url ?? ""));
	await admin(deps, sent.body.post_id ?? "", "publish");
	return sent.body.post_id ?? "";
}

async function voter(deps: FeedbackDeps): Promise<string> {
	const response = await handleVoter(
		request("/api/feedback/voter", { turnstile_token: `pass:${VOTER_ACTION}` }, fromSite),
		deps,
	);
	return ((await response.json()) as { voter_token: string }).voter_token;
}

const vote = async (deps: FeedbackDeps, postId: string, value: number, voterToken: string) => {
	const response = await handleVote(
		request("/api/feedback/vote", { post_id: postId, value, voter_token: voterToken }, fromSite),
		deps,
	);
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

describe("a post from an instance", () => {
	it("waits for the human check and a maintainer before it is public", async () => {
		const { deps } = setup();
		const sent = await send(deps);
		expect(sent.status).toBe(201);
		expect(sent.body.confirm_url).toMatch(new RegExp(`^${SITE}/feedback/confirm\\?id=[0-9a-f]{32}&exp=\\d+&t=`));
		expect(sent.body.expires_at).toBe(new Date(START + CONFIRM_TTL_MS).toISOString());
		const link = linkOf(sent.body.confirm_url ?? "");
		expect((await list(deps)).posts).toEqual([]);
		// The person sees the post before the check.
		const preview = await handlePreview(request("/api/feedback/preview", link, fromSite), deps);
		expect(await preview.json()).toMatchObject({ status: "unconfirmed", post: { title: "Dark mode for Sheets" } });
		// A maintainer cannot publish a post that did not pass the human check.
		expect((await admin(deps, link.id, "publish")).status).toBe(400);
		expect(await (await confirm(deps, link)).json()).toEqual({ status: "review" });
		expect((await list(deps)).posts).toEqual([]);
		expect(await (await admin(deps, link.id, "publish")).json()).toEqual({ status: "published" });
		const [post] = (await list(deps)).posts;
		expect(post).toMatchObject({
			id: link.id,
			kind: "idea",
			title: "Dark mode for Sheets",
			author_name: "Ada Lovelace",
			attachments: [{ kind: "image", url: ATTACHMENT }],
			up: 0,
			down: 0,
			my_vote: 0,
		});
		// The facts of the instance stay with the maintainers. Only the attachment links name the host.
		expect(Object.keys(post ?? {})).not.toEqual(expect.arrayContaining(["instance_host"]));
		const text = JSON.stringify(post);
		expect(text).not.toContain("fbr_");
		expect(text).not.toContain("Test Browser");
	});

	it("is the same post when the instance sends it again, and the first text and expiry stay", async () => {
		const { deps, advance } = setup();
		const first = buildFeedbackPost(facts());
		const sent = await send(deps, first);
		advance(24 * 60 * 60 * 1000);
		const again = await send(deps, { ...first, title: "Changed" });
		expect(again.status).toBe(200);
		expect(again.body.post_id).toBe(sent.body.post_id);
		// The cleanup removes the post 48 hours after the first request, so the new link ends at the same time.
		expect(again.body.expires_at).toBe(sent.body.expires_at);
		const preview = await handlePreview(
			request("/api/feedback/preview", linkOf(again.body.confirm_url ?? ""), fromSite),
			deps,
		);
		expect(await preview.json()).toMatchObject({ post: { title: "Dark mode for Sheets" } });
	});

	it("is refused when it links to a different host, and when Turnstile is not set up", async () => {
		const { deps } = setup();
		const bad = buildFeedbackPost(
			facts({ attachments: [{ kind: "image", url: ATTACHMENT.replace(HOST, "evil.test") }] }),
		);
		expect((await send(deps, bad)).status).toBe(400);
		const off = setup({ turnstileSecret: undefined }).deps;
		expect((await send(off)).status).toBe(503);
		const browser = await handleCreatePost(
			request("/api/feedback/posts", buildFeedbackPost(facts()), { Origin: "https://evil.test" }),
			deps,
		);
		expect(browser.status).toBe(403);
	});

	it("stops at the limit of unconfirmed posts of one host, and these posts go after 48 hours", async () => {
		const { deps, advance } = setup();
		for (let i = 0; i < MAX_UNCONFIRMED_PER_HOST; i++) expect((await send(deps)).status).toBe(201);
		expect((await send(deps)).status).toBe(429);
		// A different host has its own count.
		const other = buildFeedbackPost(facts({ host: "other.example.com", attachments: [] }));
		expect((await send(deps, other)).status).toBe(201);
		advance(CONFIRM_TTL_MS + 1);
		expect((await send(deps)).status).toBe(201);
		const rows = await db.prepare("SELECT COUNT(*) AS n FROM feedback_posts").first<number>("n");
		expect(rows).toBe(1);
	});
});

describe("the confirmation link", () => {
	it("needs the correct token, works for 48 hours, and needs a Turnstile token of its own form", async () => {
		const { deps, advance } = setup();
		const link = linkOf((await send(deps)).body.confirm_url ?? "");
		expect((await confirm(deps, { ...link, t: `${link.t.slice(0, -1)}x` })).status).toBe(400);
		expect((await confirm(deps, { ...link, exp: String(Number(link.exp) + 1) })).status).toBe(400);
		// A voter token of Turnstile is not valid for the confirmation.
		expect(await (await confirm(deps, link, `pass:${VOTER_ACTION}`)).json()).toEqual({ error: "challenge_failed" });
		expect(await (await confirm(deps, link, "fail:x")).json()).toEqual({ error: "challenge_failed" });
		advance(CONFIRM_TTL_MS + 1);
		expect((await confirm(deps, link)).status).toBe(410);
	});

	it("shows the state after the check, and a hidden post as in review", async () => {
		const { deps, advance } = setup();
		const link = linkOf((await send(deps)).body.confirm_url ?? "");
		await confirm(deps, link);
		await admin(deps, link.id, "hide");
		advance(CONFIRM_TTL_MS + 1);
		const preview = await handlePreview(request("/api/feedback/preview", link, fromSite), deps);
		expect(await preview.json()).toMatchObject({ status: "review" });
	});
});

describe("the admin API", () => {
	it("needs the bearer token, and is off without the secret", async () => {
		const { deps } = setup();
		const id = linkOf((await send(deps)).body.confirm_url ?? "").id;
		expect((await admin(deps, id, "publish", "wrong-token-0123456789abcdef-0123")).status).toBe(401);
		expect((await admin(setup({ adminToken: undefined }).deps, id, "publish")).status).toBe(503);
		const listed = await handleAdminList(
			request("/api/feedback/admin/posts?status=unconfirmed", undefined, { Authorization: `Bearer ${ADMIN}` }),
			deps,
		);
		// The maintainers see the facts of the instance.
		expect(await listed.json()).toMatchObject({
			posts: [{ id, instance_host: HOST, user_agent: "Test Browser", status: "unconfirmed" }],
		});
	});

	it("hides a post from the list and removes a post with its votes", async () => {
		const { deps } = setup();
		const id = await published(deps);
		const token = await voter(deps);
		await vote(deps, id, 1, token);
		expect(await (await admin(deps, id, "hide")).json()).toEqual({ status: "hidden" });
		expect((await list(deps)).posts).toEqual([]);
		expect((await vote(deps, id, -1, token)).status).toBe(404);
		// A vote on a hidden post does not change, so the counts are correct when a maintainer publishes it again.
		expect((await vote(deps, id, 0, token)).status).toBe(404);
		await admin(deps, id, "publish");
		expect((await list(deps, "", token)).posts[0]).toMatchObject({ up: 1, down: 0, my_vote: 1 });
		expect(await (await admin(deps, id, "delete")).json()).toEqual({ status: "deleted" });
		const votes = await db.prepare("SELECT COUNT(*) AS n FROM feedback_votes").first<number>("n");
		expect(votes).toBe(0);
	});
});

describe("a vote", () => {
	it("counts one time for each voter, changes, and goes", async () => {
		const { deps } = setup();
		const id = await published(deps);
		const ada = await voter(deps);
		const alan = await voter(deps);
		expect((await vote(deps, id, 1, ada)).body).toEqual({ up: 1, down: 0, my_vote: 1 });
		expect((await vote(deps, id, 1, ada)).body).toEqual({ up: 1, down: 0, my_vote: 1 });
		expect((await vote(deps, id, 1, alan)).body).toEqual({ up: 2, down: 0, my_vote: 1 });
		expect((await vote(deps, id, -1, ada)).body).toEqual({ up: 1, down: 1, my_vote: -1 });
		expect((await list(deps, "", ada)).posts[0]).toMatchObject({ up: 1, down: 1, my_vote: -1 });
		expect((await vote(deps, id, 0, ada)).body).toEqual({ up: 1, down: 0, my_vote: 0 });
		expect((await list(deps, "", ada)).posts[0]).toMatchObject({ my_vote: 0 });
	});

	it("counts correctly when votes come at the same time", async () => {
		const { deps } = setup();
		const id = await published(deps);
		const voters = await Promise.all(Array.from({ length: 6 }, () => voter(deps)));
		await Promise.all(voters.map((token, i) => vote(deps, id, i % 3 === 0 ? -1 : 1, token)));
		expect((await list(deps)).posts[0]).toMatchObject({ up: 4, down: 2 });
	});

	it("needs a voter token from the site, and a published post", async () => {
		const { deps } = setup();
		const id = await published(deps);
		const token = await voter(deps);
		const [voterId] = token.split(".");
		expect((await vote(deps, id, 1, `${voterId}.forged`)).status).toBe(401);
		expect((await vote(deps, id, 2, token)).status).toBe(400);
		const review = linkOf((await send(deps)).body.confirm_url ?? "");
		await confirm(deps, review);
		expect((await vote(deps, review.id, 1, token)).status).toBe(404);
		const refused = await handleVoter(request("/api/feedback/voter", { turnstile_token: "fail:x" }, fromSite), deps);
		expect(refused.status).toBe(400);
	});
});

describe("the public list", () => {
	it("sorts by score or by time, and filters by kind", async () => {
		const { deps, advance } = setup();
		const low = await published(deps, { title: "Low", kind: "bug" });
		advance(1000);
		const high = await published(deps, { title: "High" });
		advance(1000);
		await published(deps, { title: "New" });
		const voters = await Promise.all([voter(deps), voter(deps)]);
		for (const token of voters) await vote(deps, high, 1, token);
		await vote(deps, low, -1, voters[0] ?? "");
		const titles = async (query: string) => (await list(deps, query)).posts.map((post) => post.title);
		expect(await titles("?sort=top")).toEqual(["High", "New", "Low"]);
		expect(await titles("?sort=new")).toEqual(["New", "High", "Low"]);
		expect(await titles("?kind=bug")).toEqual(["Low"]);
		const bad = await handleListPosts(request("/api/feedback/posts?sort=random"), deps);
		expect(bad.status).toBe(400);
	});

	it("shows the votes of the voter on a full page of 100 posts", async () => {
		const { deps } = setup();
		const id = await published(deps);
		const token = await voter(deps);
		await vote(deps, id, 1, token);
		await db.batch(
			Array.from({ length: 100 }, (_, i) =>
				db
					.prepare(
						`INSERT INTO feedback_posts (id, kind, title, description, instance_host, report_id, status, created_at, published_at)
						VALUES (?, 'idea', 'Other', 'Text', ?, ?, 'published', ?, ?)`,
					)
					.bind(
						i.toString(16).padStart(32, "0"),
						"other.example.com",
						`fbr_01JD3V0Y9XG8Q2W4E6R8T0${String(i).padStart(4, "0")}`,
						START,
						START,
					),
			),
		);
		const result = await list(deps, "?sort=top", token);
		expect(result.posts).toHaveLength(100);
		expect(result.posts[0]).toMatchObject({ id, up: 1, my_vote: 1 });
	});

	it("works with no voting when Turnstile is not set up", async () => {
		const { deps } = setup();
		await published(deps);
		const off = setup({ turnstileSiteKey: undefined }).deps;
		const result = await list(off);
		expect(result.voting).toBe(false);
		expect(result.posts).toHaveLength(1);
	});
});

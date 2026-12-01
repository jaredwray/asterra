import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
	guarded,
	handleConfig,
	handleConfirm,
	handleSubscribe,
	handleUnsubscribe,
	MAX_SENDS_PER_DAY,
	type NewsletterDeps,
	PENDING_TTL_MS,
	RESEND_INTERVAL_MS,
} from "../../src/newsletter/handlers.ts";
import type { SubscriberDoc, SubscriberMirror } from "../../src/newsletter/mongo.ts";
import { CONFIRM_TTL_MS, signConfirm } from "../../src/newsletter/tokens.ts";
import { HONEYPOT_FIELD } from "../../src/newsletter/validate.ts";

const db = (env as unknown as { DB: D1Database }).DB;
const SITE = "https://site.test";
const SECRET = "test-cron-secret-0123456789abcdef";
const START = Date.UTC(2026, 11, 1, 12);

type SentMail = { to: string; text: string };

function setup(overrides: Partial<NewsletterDeps> = {}) {
	const sent: SentMail[] = [];
	const verifyCalls: string[] = [];
	let now = START;
	const deps: NewsletterDeps = {
		db,
		email: {
			send: async (message: { to: string; text?: string }) => {
				sent.push({ to: message.to, text: message.text ?? "" });
				return { messageId: `m${sent.length}` };
			},
		} as unknown as NewsletterDeps["email"],
		secret: SECRET,
		siteUrl: SITE,
		from: "Asterra <updates@site.test>",
		now: () => now,
		fetch: (async (input: RequestInfo | URL) => {
			verifyCalls.push(String(input));
			return Response.json({ success: false });
		}) as typeof fetch,
		...overrides,
	};
	return {
		deps,
		sent,
		verifyCalls,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
	return new Request(`${SITE}${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: SITE, ...headers },
		body: JSON.stringify(body),
	});
}

const subscribe = (deps: NewsletterDeps, body: unknown) =>
	handleSubscribe(post("/api/newsletter/subscribe", body), deps);

/** The query parameters of the link of a kind ("confirm" or "unsubscribe") in a mail. */
function linkParams(mail: SentMail, kind: "confirm" | "unsubscribe"): URLSearchParams {
	const match = new RegExp(`${SITE}/newsletter/${kind}\\?\\S+`).exec(mail.text);
	if (!match) throw new Error(`No ${kind} link in the mail`);
	return new URL(match[0]).searchParams;
}

async function rows() {
	const { results } = await db.prepare("SELECT email, status FROM newsletter_subscribers ORDER BY email").all();
	return results;
}

describe("subscribe", () => {
	it.each([
		"",
		"plain",
		"@example.com",
		"name@",
		"name@localhost",
		"name@example.c",
		"name@@example.com",
		"two words@example.com",
		"name@exa mple.com",
		"<name@example.com>",
		"name@example.com, other@example.com",
		"na..me@example.com",
		`${"a".repeat(65)}@example.com`,
		`name@${"a".repeat(250)}.com`,
	])("refuses %j with 400, and stores and sends nothing", async (email) => {
		const { deps, sent } = setup();
		const response = await subscribe(deps, { email });
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "invalid_email" });
		expect(await rows()).toEqual([]);
		expect(sent).toEqual([]);
	});

	it.each([
		["  Reader+News@Example.COM ", "reader+news@example.com"],
		["a.b-c_d@sub.example.co.uk", "a.b-c_d@sub.example.co.uk"],
	])("accepts %j and stores it as %j", async (input, stored) => {
		const { deps, sent } = setup();
		const response = await subscribe(deps, { email: input });
		expect(response.status).toBe(200);
		expect(await rows()).toEqual([{ email: stored, status: "pending" }]);
		expect(sent.map((mail) => mail.to)).toEqual([stored]);
	});

	it("gives the same answer for a new, a pending and a confirmed address, and sends one mail", async () => {
		const { deps, sent, advance } = setup();
		const first = await (await subscribe(deps, { email: "reader@example.com" })).text();
		advance(60_000);
		const again = await (await subscribe(deps, { email: "reader@example.com" })).text();
		const [mail] = sent;
		if (!mail) throw new Error("No mail");
		const confirm = linkParams(mail, "confirm");
		const confirmed = await handleConfirm(
			post("/api/newsletter/confirm", { id: confirm.get("id"), exp: confirm.get("exp"), token: confirm.get("t") }),
			deps,
		);
		expect(confirmed.status).toBe(200);
		advance(RESEND_INTERVAL_MS);
		const afterConfirm = await (await subscribe(deps, { email: "reader@example.com" })).text();
		expect([again, afterConfirm]).toEqual([first, first]);
		expect(sent).toHaveLength(1);
	});

	it("sends a new mail to a pending address after 10 minutes, and at most 5 in total", async () => {
		const { deps, sent, advance } = setup();
		for (let index = 0; index < 7; index++) {
			expect((await subscribe(deps, { email: "reader@example.com" })).status).toBe(200);
			advance(RESEND_INTERVAL_MS);
		}
		expect(sent).toHaveLength(5);
	});

	/** Adds `count` pending addresses that got a mail one second before START. */
	async function fillSentToday(count: number) {
		const insert = db.prepare(
			"INSERT INTO newsletter_subscribers (id, email, status, created_at, confirmation_sent_at, confirmation_send_count) VALUES (?, ?, 'pending', ?, ?, 1)",
		);
		// D1 accepts at most 100 statements in one batch.
		for (let start = 0; start < count; start += 100) {
			await db.batch(
				Array.from({ length: Math.min(100, count - start) }, (_, offset) => {
					const index = start + offset;
					return insert.bind(index.toString(16).padStart(32, "0"), `filler${index}@example.com`, START, START - 1000);
				}),
			);
		}
	}

	it("refuses each address with 503 and sends nothing after mails to 200 addresses in 24 hours", async () => {
		const { deps, sent } = setup();
		await fillSentToday(MAX_SENDS_PER_DAY);
		await db
			.prepare("UPDATE newsletter_subscribers SET status = 'confirmed' WHERE email = 'filler0@example.com'")
			.run();
		// A new address, a pending address and a confirmed address get the same answer.
		for (const email of ["reader@example.com", "filler1@example.com", "filler0@example.com"]) {
			const response = await subscribe(deps, { email });
			expect(response.status).toBe(503);
			expect(await response.json()).toEqual({ error: "mail_unavailable" });
		}
		expect(sent).toEqual([]);
	});

	it("sends one mail when two addresses ask for the last place under the daily cap at the same time", async () => {
		const { deps, sent } = setup();
		await fillSentToday(MAX_SENDS_PER_DAY - 1);
		const responses = await Promise.all([
			subscribe(deps, { email: "first@example.com" }),
			subscribe(deps, { email: "second@example.com" }),
		]);
		expect(responses.map((response) => response.status).sort()).toEqual([200, 503]);
		expect(sent).toHaveLength(1);
	});

	it("keeps a pending address for 30 days after its last mail, so the link of that mail works", async () => {
		const { deps, sent, advance } = setup();
		await subscribe(deps, { email: "reader@example.com" });
		advance(PENDING_TTL_MS - 60_000);
		await subscribe(deps, { email: "reader@example.com" });
		advance(120_000);
		// A subscribe of a different address removes the old pending rows.
		await subscribe(deps, { email: "other@example.com" });
		const mail = sent[1];
		if (!mail) throw new Error("No second mail");
		const confirm = linkParams(mail, "confirm");
		const confirmed = await handleConfirm(
			post("/api/newsletter/confirm", { id: confirm.get("id"), exp: confirm.get("exp"), token: confirm.get("t") }),
			deps,
		);
		expect(confirmed.status).toBe(200);
		advance(PENDING_TTL_MS + 1);
		await subscribe(deps, { email: "third@example.com" });
		expect((await rows()).map((row) => row.email)).toEqual(["reader@example.com", "third@example.com"]);
	});

	it("refuses a body of more than 4096 bytes with 400, and stops the read", async () => {
		const { deps } = setup();
		let pulled = 0;
		const chunks = 64;
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled++;
				if (pulled > chunks) controller.close();
				else controller.enqueue(new Uint8Array(4096).fill(32));
			},
		});
		const streamed = new Request(`${SITE}/api/newsletter/subscribe`, {
			method: "POST",
			headers: { Origin: SITE },
			body: stream,
			duplex: "half",
		} as RequestInit);
		const response = await handleSubscribe(streamed, deps);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "invalid_request" });
		expect(pulled).toBeLessThan(chunks);

		// A declared length over the limit: the body is not read at all.
		const declared = post("/api/newsletter/subscribe", { email: "reader@example.com" }, { "Content-Length": "5000" });
		expect((await handleSubscribe(declared, deps)).status).toBe(400);
		expect(declared.bodyUsed).toBe(false);
		expect(await rows()).toEqual([]);
	});

	it("gives the claim back when the mail fails, so a retry sends the mail", async () => {
		const { deps, sent } = setup();
		const failing = {
			...deps,
			email: { send: () => Promise.reject(new Error("down")) } as unknown as NewsletterDeps["email"],
		};
		expect((await subscribe(failing, { email: "reader@example.com" })).status).toBe(503);
		expect((await subscribe(deps, { email: "reader@example.com" })).status).toBe(200);
		expect(sent).toHaveLength(1);
	});

	it("answers a filled honeypot as a success, and stores and sends nothing", async () => {
		const { deps, sent } = setup();
		const response = await subscribe(deps, { email: "bot@example.com", [HONEYPOT_FIELD]: "Acme" });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ status: "pending" });
		expect(await rows()).toEqual([]);
		expect(sent).toEqual([]);
	});

	it("refuses with 503 and stores nothing when the secret is missing or short", async () => {
		for (const secret of [undefined, "short-secret"]) {
			const { deps, sent } = setup({ secret });
			const response = await subscribe(deps, { email: "reader@example.com" });
			expect(response.status).toBe(503);
			expect(await response.json()).toEqual({ error: "not_configured" });
			expect(sent).toEqual([]);
		}
		expect(await rows()).toEqual([]);
	});

	it("refuses a POST from a page of another site with 403", async () => {
		const { deps } = setup();
		for (const handle of [handleSubscribe, handleConfirm, handleUnsubscribe]) {
			const response = await handle(
				post("/api/newsletter/x", { email: "reader@example.com" }, { Origin: "https://evil.test" }),
				deps,
			);
			expect(response.status).toBe(403);
		}
		expect(await rows()).toEqual([]);
	});

	it("answers 429 when the IP limit refuses, and does not read the body", async () => {
		const keys: string[] = [];
		const { deps, sent } = setup({
			limiter: {
				limit: async ({ key }) => {
					keys.push(key);
					return { success: false };
				},
			},
		});
		// Confirm and unsubscribe too: their links are bearer tokens, and each change can reach MongoDB.
		for (const handle of [handleSubscribe, handleConfirm, handleUnsubscribe]) {
			const request = post("/api/newsletter/x", { email: "reader@example.com" }, { "CF-Connecting-IP": "192.0.2.1" });
			const response = await handle(request, deps);
			expect(response.status).toBe(429);
			expect(request.bodyUsed).toBe(false);
		}
		// A subscribe has its own count, so a reader who opens a link still has the limit of a subscribe.
		expect(keys).toEqual(["192.0.2.1", "link:192.0.2.1", "link:192.0.2.1"]);
		expect(sent).toEqual([]);
	});
});

describe("Turnstile", () => {
	const turnstile = { turnstileSecret: "turnstile-secret", turnstileSiteKey: "site-key" };

	it("requires a token that passes verification when it is set up", async () => {
		const { deps, sent, verifyCalls } = setup(turnstile);
		const missing = await subscribe(deps, { email: "reader@example.com" });
		const failed = await subscribe(deps, { email: "reader@example.com", turnstile_token: "bad" });
		expect([missing.status, failed.status]).toEqual([400, 400]);
		expect(await failed.json()).toEqual({ error: "challenge_failed" });
		expect(verifyCalls).toHaveLength(1);
		expect(sent).toEqual([]);

		const passing = setup({ ...turnstile, fetch: (async () => Response.json({ success: true })) as typeof fetch });
		expect((await subscribe(passing.deps, { email: "reader@example.com", turnstile_token: "good" })).status).toBe(200);
		expect(passing.sent).toHaveLength(1);
	});

	it("does not call siteverify and gives no site key when it is not set up", async () => {
		const { deps, verifyCalls } = setup();
		expect((await subscribe(deps, { email: "reader@example.com" })).status).toBe(200);
		expect(verifyCalls).toEqual([]);
		expect(await handleConfig(deps).json()).toEqual({ turnstile_site_key: null });

		// The secret without the site key: the form shows no widget, so the API must not ask for a token.
		const secretOnly = setup({ turnstileSecret: "turnstile-secret" });
		expect((await subscribe(secretOnly.deps, { email: "reader@example.com" })).status).toBe(200);
		expect(secretOnly.verifyCalls).toEqual([]);
		expect(await handleConfig(secretOnly.deps).json()).toEqual({ turnstile_site_key: null });
		expect(await handleConfig(setup(turnstile).deps).json()).toEqual({ turnstile_site_key: "site-key" });
	});
});

describe("confirm and unsubscribe", () => {
	async function subscribed() {
		const context = setup();
		await subscribe(context.deps, { email: "reader@example.com" });
		const [mail] = context.sent;
		if (!mail) throw new Error("No mail");
		return { ...context, confirm: linkParams(mail, "confirm"), unsubscribe: linkParams(mail, "unsubscribe") };
	}

	const confirmBody = (params: URLSearchParams) => ({
		id: params.get("id"),
		exp: params.get("exp"),
		token: params.get("t"),
	});

	it("confirms with the link of the mail, and a second confirm also gets 200", async () => {
		const { deps, confirm } = await subscribed();
		for (let index = 0; index < 2; index++) {
			const response = await handleConfirm(post("/api/newsletter/confirm", confirmBody(confirm)), deps);
			expect(await response.json()).toEqual({ status: "confirmed" });
		}
		expect(await rows()).toEqual([{ email: "reader@example.com", status: "confirmed" }]);
	});

	it("refuses a changed token, a changed expiry and a token for a different row", async () => {
		const { deps, confirm } = await subscribed();
		const body = confirmBody(confirm);
		const token = body.token ?? "";
		const changed = `${token.startsWith("A") ? "B" : "A"}${token.slice(1)}`;
		const otherId = "f".repeat(32);
		const cases = [
			{ ...body, token: changed },
			{ ...body, exp: String(Number(body.exp) + 1) },
			{ ...body, id: otherId, token: await signConfirm(SECRET, body.id ?? "", Number(body.exp)) },
			{ ...body, id: otherId },
		];
		for (const request of cases) {
			const response = await handleConfirm(post("/api/newsletter/confirm", request), deps);
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({ error: "invalid_link" });
		}
		expect(await rows()).toEqual([{ email: "reader@example.com", status: "pending" }]);
	});

	it("refuses an expired link with 410", async () => {
		const { deps, confirm, advance } = await subscribed();
		advance(CONFIRM_TTL_MS + 1);
		const response = await handleConfirm(post("/api/newsletter/confirm", confirmBody(confirm)), deps);
		expect(response.status).toBe(410);
		expect(await rows()).toEqual([{ email: "reader@example.com", status: "pending" }]);
	});

	it("removes the row with the unsubscribe link, also a second time, and refuses a confirm token there", async () => {
		const { deps, confirm, unsubscribe } = await subscribed();
		const wrongPurpose = await handleUnsubscribe(
			post("/api/newsletter/unsubscribe", { id: confirm.get("id"), token: confirm.get("t") }),
			deps,
		);
		expect(wrongPurpose.status).toBe(400);
		expect(await rows()).toHaveLength(1);

		const body = { id: unsubscribe.get("id"), token: unsubscribe.get("t") };
		for (let index = 0; index < 2; index++) {
			const response = await handleUnsubscribe(post("/api/newsletter/unsubscribe", body), deps);
			expect(await response.json()).toEqual({ status: "unsubscribed" });
		}
		expect(await rows()).toEqual([]);
	});
});

/** A stand-in for the MongoDB collection. `down` makes each change fail, as a MongoDB that does not answer. */
function fakeMirror() {
	const docs = new Map<string, SubscriberDoc>();
	/**
	 * `beforePut` runs while a write waits for MongoDB, and `afterRemove` runs after a removal, each one as a different
	 * request at the same time. Each hook runs one time.
	 */
	const state: {
		down: boolean;
		beforePut?: (() => Promise<void>) | undefined;
		afterRemove?: (() => Promise<void>) | undefined;
	} = { down: false };
	const check = () => {
		if (state.down) throw new Error("MongoDB does not answer");
	};
	const mirror: SubscriberMirror = {
		put: async (doc) => {
			check();
			const before = state.beforePut;
			state.beforePut = undefined;
			await before?.();
			docs.set(doc._id, doc);
		},
		// As the real copy does, an empty list sends nothing to MongoDB.
		remove: async (ids) => {
			if (ids.length === 0) return;
			check();
			for (const id of ids) docs.delete(id);
			const after = state.afterRemove;
			state.afterRemove = undefined;
			await after?.();
		},
		close: async () => {},
	};
	return { mirror, docs, state };
}

describe("the copy in MongoDB", () => {
	const confirmLink = (params: URLSearchParams) =>
		post("/api/newsletter/confirm", { id: params.get("id"), exp: params.get("exp"), token: params.get("t") });
	const unsubscribeLink = (params: URLSearchParams) =>
		post("/api/newsletter/unsubscribe", { id: params.get("id"), token: params.get("t") });

	it("follows the row through subscribe, confirm and unsubscribe", async () => {
		const { mirror, docs } = fakeMirror();
		const { deps, sent } = setup({ mirror });
		await subscribe(deps, { email: " Reader@Example.com " });
		const [mail] = sent;
		if (!mail) throw new Error("No mail");
		const id = linkParams(mail, "confirm").get("id") ?? "";
		expect(docs.get(id)).toEqual({
			_id: id,
			email: "reader@example.com",
			status: "pending",
			created_at: new Date(START),
			confirmed_at: null,
		});

		expect((await handleConfirm(confirmLink(linkParams(mail, "confirm")), deps)).status).toBe(200);
		expect(docs.get(id)).toMatchObject({ status: "confirmed", confirmed_at: new Date(START) });

		expect((await handleUnsubscribe(unsubscribeLink(linkParams(mail, "unsubscribe")), deps)).status).toBe(200);
		expect(docs.size).toBe(0);
	});

	it("answers 503 and sends no mail when MongoDB fails at subscribe, and a retry writes the copy", async () => {
		const { mirror, docs, state } = fakeMirror();
		const { deps, sent } = setup({ mirror });
		state.down = true;
		expect((await guarded(() => subscribe(deps, { email: "reader@example.com" }))).status).toBe(503);
		expect(sent).toEqual([]);

		state.down = false;
		expect((await subscribe(deps, { email: "reader@example.com" })).status).toBe(200);
		expect(sent).toHaveLength(1);
		expect([...docs.values()].map((doc) => doc.email)).toEqual(["reader@example.com"]);
	});

	it("keeps the row in D1 when MongoDB fails at unsubscribe, so a retry removes the address from both", async () => {
		const { mirror, docs, state } = fakeMirror();
		const { deps, sent } = setup({ mirror });
		await subscribe(deps, { email: "reader@example.com" });
		const [mail] = sent;
		if (!mail) throw new Error("No mail");
		await handleConfirm(confirmLink(linkParams(mail, "confirm")), deps);

		state.down = true;
		const failed = await guarded(() => handleUnsubscribe(unsubscribeLink(linkParams(mail, "unsubscribe")), deps));
		expect(failed.status).toBe(503);
		expect(await rows()).toEqual([{ email: "reader@example.com", status: "confirmed" }]);
		expect(docs.size).toBe(1);

		state.down = false;
		expect((await handleUnsubscribe(unsubscribeLink(linkParams(mail, "unsubscribe")), deps)).status).toBe(200);
		expect(await rows()).toEqual([]);
		expect(docs.size).toBe(0);
	});

	it("answers 503 when MongoDB fails at confirm, and a second confirm writes the confirmed copy", async () => {
		const { mirror, docs, state } = fakeMirror();
		const { deps, sent } = setup({ mirror });
		await subscribe(deps, { email: "reader@example.com" });
		const [mail] = sent;
		if (!mail) throw new Error("No mail");

		state.down = true;
		expect((await guarded(() => handleConfirm(confirmLink(linkParams(mail, "confirm")), deps))).status).toBe(503);
		state.down = false;
		expect((await handleConfirm(confirmLink(linkParams(mail, "confirm")), deps)).status).toBe(200);
		expect([...docs.values()].map((doc) => doc.status)).toEqual(["confirmed"]);
	});

	it("does not leave an address in MongoDB alone when an unsubscribe comes during the write of a subscribe", async () => {
		const { mirror, docs, state } = fakeMirror();
		const { deps, sent } = setup({ mirror });
		await subscribe(deps, { email: "reader@example.com" });
		const [mail] = sent;
		if (!mail) throw new Error("No mail");
		const unsubscribe = unsubscribeLink(linkParams(mail, "unsubscribe"));

		// A second subscribe reads the row. Its write to MongoDB lands after a complete unsubscribe.
		state.beforePut = async () => {
			expect((await handleUnsubscribe(unsubscribe, deps)).status).toBe(200);
		};
		await subscribe(deps, { email: "reader@example.com" });
		expect(await rows()).toEqual([]);
		expect(docs.size).toBe(0);
	});

	it("does not leave an address in MongoDB alone when a confirm writes between the two steps of an unsubscribe", async () => {
		const { mirror, docs, state } = fakeMirror();
		const { deps, sent } = setup({ mirror });
		await subscribe(deps, { email: "reader@example.com" });
		const [mail] = sent;
		if (!mail) throw new Error("No mail");

		// The unsubscribe removes the document. Before it deletes the row, a complete confirm writes the document
		// again and reads the row, which is still there.
		state.afterRemove = async () => {
			expect((await handleConfirm(confirmLink(linkParams(mail, "confirm")), deps)).status).toBe(200);
		};
		expect((await handleUnsubscribe(unsubscribeLink(linkParams(mail, "unsubscribe")), deps)).status).toBe(200);
		expect(await rows()).toEqual([]);
		expect(docs.size).toBe(0);
	});

	it("does not leave an address in MongoDB alone when an unsubscribe comes during a corrective write", async () => {
		const { mirror, docs, state } = fakeMirror();
		const { deps, sent } = setup({ mirror });
		await subscribe(deps, { email: "reader@example.com" });
		const [mail] = sent;
		if (!mail) throw new Error("No mail");

		// A second subscribe reads the pending row. A confirm lands during its write, so it writes the confirmed row
		// again. A complete unsubscribe lands during that corrective write.
		state.beforePut = async () => {
			expect((await handleConfirm(confirmLink(linkParams(mail, "confirm")), deps)).status).toBe(200);
			state.beforePut = async () => {
				expect((await handleUnsubscribe(unsubscribeLink(linkParams(mail, "unsubscribe")), deps)).status).toBe(200);
			};
		};
		await subscribe(deps, { email: "reader@example.com" });
		expect(await rows()).toEqual([]);
		expect(docs.size).toBe(0);
	});

	it("removes a pending address from the copy when it leaves D1 after 30 days", async () => {
		const { mirror, docs } = fakeMirror();
		const { deps, advance } = setup({ mirror });
		await subscribe(deps, { email: "old@example.com" });
		advance(PENDING_TTL_MS + 1);
		await subscribe(deps, { email: "new@example.com" });
		expect([...docs.values()].map((doc) => doc.email)).toEqual(["new@example.com"]);
	});
});

import { env } from "cloudflare:workers";
import { buildFeedbackPost, FEEDBACK_SITE_URL } from "@asterra/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import websiteMigration from "../migrations/0048_feedback_website.sql?raw";
import { runScheduled } from "../src/scheduled.ts";
import { type Actor, api, callTool, codeOf, createActor, mcp, ORIGIN, PASSWORD, request, seedOrg } from "./helpers.ts";

// Feedback: a person sends a bug report or an idea, and the Worker sends a post to the public website. The feature
// is off by default, only owners and admins change it, and only a person can send a report. The attachments are
// public at an address with a secret token, and they are never active content.

const POSTS_URL = `${FEEDBACK_SITE_URL}/api/feedback/posts`;
const EXPIRES = "2030-01-01T00:00:00.000Z";

let owner: Actor;
let ada: Actor;
let bot: Actor;
let admin: Actor;

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	admin = await createActor(owner, {
		kind: "human",
		display_name: "Alan Admin",
		address: "alan@dock.test",
		org_role: "admin",
		password: PASSWORD,
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** The answer of the website to a new post: the id `n` as 32 hex digits, and its confirmation link. */
function created(n: number, status = 201): Response {
	const id = n.toString(16).padStart(32, "0");
	return Response.json(
		{ post_id: id, confirm_url: `${FEEDBACK_SITE_URL}/feedback/confirm?id=${id}&exp=1&t=x`, expires_at: EXPIRES },
		{ status },
	);
}

const postId = (n: number) => n.toString(16).padStart(32, "0");

/** The requests that reach the website. Each one gets `answer`, or a created post. */
function fakeWebsite(answer?: () => Response | Promise<Response>) {
	const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const req = new Request(input, init);
		calls.push({ url: req.url, headers: req.headers, body: (await req.json()) as Record<string, unknown> });
		if (answer) return await answer();
		return created(100 + calls.length);
	});
	return { calls, spy };
}

async function turnOn(by: Actor = owner) {
	return await by.call("feedback.update_settings", { enabled: true });
}

/** The bytes of a PNG image of 640 × 480 pixels: the signature and the IHDR chunk are enough for the type. */
function png(): string {
	const bytes = new Uint8Array(33);
	bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
	const view = new DataView(bytes.buffer);
	view.setUint32(16, 640);
	view.setUint32(20, 480);
	bytes.set([8, 6, 0, 0, 0], 24);
	return btoa(String.fromCharCode(...bytes));
}

/** The bytes of the start of a WebM video: an EBML header with the DocType `webm`. */
function webm(): string {
	const bytes = [0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, ..."webm"].map((value) =>
		typeof value === "string" ? value.charCodeAt(0) : value,
	);
	return btoa(String.fromCharCode(...bytes, ...new Array(32).fill(0)));
}

const text = (value: string) => btoa(value);

const report = {
	kind: "bug" as const,
	title: "The inbox does not load",
	description: "I open Mail and see a blank page. cc @octocat",
	include: { name: true },
	context: { app_version: "0.0.0", page: "mail", user_agent: "Test Browser" },
};

/** "ok" for a call that works, else the code of its error. For calls that run at the same time. */
const outcome = (call: Promise<unknown>) =>
	call.then(
		() => "ok",
		(caught: unknown) => (caught as { code?: string }).code ?? String(caught),
	);

const countOf = (list: string[], value: string) => list.filter((item) => item === value).length;

const reportCount = async () =>
	(await env.DIRECTORY.prepare("SELECT COUNT(*) AS n FROM feedback_reports").first<number>("n")) ?? 0;

const reportRow = async (id: string) =>
	await env.DIRECTORY.prepare("SELECT status, post_id FROM feedback_reports WHERE id = ?")
		.bind(id)
		.first<{ status: string; post_id: string | null }>();

describe("the feedback settings", () => {
	it("start off, so the operations refuse and nothing reaches the website", async () => {
		const website = fakeWebsite();
		expect(await owner.call("feedback.get_settings")).toEqual({ enabled: false });
		expect(await ada.call("feedback.get_status")).toMatchObject({
			enabled: false,
			can_submit: false,
			site_url: null,
		});
		expect(await codeOf(ada.call("feedback.upload_attachment", { content_base64: png() }))).toBe("forbidden");
		expect(await codeOf(ada.call("feedback.submit", report))).toBe("forbidden");
		expect(website.calls).toEqual([]);
	});

	it("let owners and admins turn feedback on and off, through REST and MCP", async () => {
		const saved = await turnOn(admin);
		expect(saved).toEqual({ enabled: true });
		expect((await callTool(owner.key, "feedback_get_settings")).structuredContent).toEqual(saved);
		expect(await owner.call("feedback.update_settings", { enabled: false })).toEqual({ enabled: false });
		expect(await codeOf(ada.call("feedback.submit", report))).toBe("forbidden");
	});

	it("refuse members, agents, service accounts and a key of an admin without the scope", async () => {
		const { principal: service } = await owner.call("directory.create_service_account", {
			display_name: "CI Pipeline",
			address: "ci@dock.test",
			sponsor_id: ada.id,
		});
		const { api_key: serviceKey } = await owner.call("account.create_api_key", {
			principal_id: service.id,
			label: "ci",
		});
		for (const key of [ada.key, bot.key, serviceKey.secret]) {
			expect(await codeOf(api(key)("feedback.get_settings", {}))).toBe("forbidden");
			expect(await codeOf(api(key)("feedback.update_settings", { enabled: true }))).toBe("forbidden");
		}
		const { api_key: reader } = await admin.call("account.create_api_key", {
			principal_id: admin.id,
			label: "read only",
			scopes: ["directory.read"],
		});
		expect((await api(reader.secret)("feedback.get_settings", {})).enabled).toBe(false);
		expect(await codeOf(api(reader.secret)("feedback.update_settings", { enabled: true }))).toBe("forbidden");
		expect((await owner.call("feedback.get_settings")).enabled).toBe(false);
	});
});

describe("the upgrade from feedback on GitHub", () => {
	// The deploy applies 0048 while the Worker from before runs, and a failed upgrade rolls back to that Worker.
	it("removes the token and turns feedback off, and the statements of the Worker from before still run", async () => {
		const db = env.DIRECTORY;
		const run = (statements: string[]) => db.batch(statements.map((sql) => db.prepare(sql)));
		// The schema of 0042, with feedback on GitHub turned on.
		await run([
			"ALTER TABLE feedback_reports DROP COLUMN post_id",
			"ALTER TABLE feedback_reports DROP COLUMN confirm_url",
			"ALTER TABLE feedback_reports DROP COLUMN confirm_expires_at",
			`INSERT OR REPLACE INTO feedback_settings (id, enabled, repo_owner, repo_name, github_token, updated_at)
			VALUES (1, 1, 'acme', 'asterra', 'sealed-token', 1)`,
		]);
		await run(websiteMigration.split("--> statement-breakpoint"));
		// A change of the Worker from before that read the row before the migration does not save.
		const stale = await db
			.prepare(
				`UPDATE feedback_settings SET enabled = 1, github_token = 'sealed-token', updated_at = 2
				WHERE id = 1 AND updated_at = 1`,
			)
			.run();
		expect(stale.meta.changes).toBe(0);
		expect(
			await db.prepare("SELECT enabled, repo_owner, repo_name, github_token, updated_at FROM feedback_settings").all(),
		).toMatchObject({ results: [{ enabled: 0, repo_owner: "acme", repo_name: "asterra", github_token: null }] });
		const now = Date.now();
		await run([
			`INSERT INTO feedback_reports (id, principal_id, kind, status, idempotency_key, created_at, updated_at)
			VALUES ('fbr_01JD3V0Y9XG8Q2W4E6R8T0Y2V4', '${ada.id}', 'bug', 'pending', NULL, ${now}, ${now})`,
			`UPDATE feedback_reports SET status = 'sent', issue_number = 7, issue_url = 'https://github.com/acme/asterra/issues/7',
			updated_at = ${now} WHERE id = 'fbr_01JD3V0Y9XG8Q2W4E6R8T0Y2V4'`,
		]);
		expect(await reportRow("fbr_01JD3V0Y9XG8Q2W4E6R8T0Y2V4")).toEqual({ status: "sent", post_id: null });
		// The new Worker works on the same schema.
		expect(await turnOn()).toEqual({ enabled: true });
		fakeWebsite();
		expect(await ada.call("feedback.submit", report)).toMatchObject({ delivery: "website" });
	});
});

describe("a report", () => {
	it("becomes a post on the website with the name of the person, and without the address or the id", async () => {
		await turnOn();
		const website = fakeWebsite();
		expect(await ada.call("feedback.get_status")).toMatchObject({
			enabled: true,
			can_submit: true,
			site_url: `${FEEDBACK_SITE_URL}/feedback`,
		});
		const image = await ada.call("feedback.upload_attachment", { content_base64: png() });
		expect(image).toMatchObject({ kind: "image", mime_type: "image/png", width: 640, height: 480 });
		const video = await ada.call("feedback.upload_attachment", { content_base64: webm() });
		expect(video).toMatchObject({ kind: "video", mime_type: "video/webm", width: null });
		const sent = await ada.call("feedback.submit", {
			...report,
			attachments: [
				{ id: image.id, token: image.token },
				{ id: video.id, token: video.token },
			],
		});
		expect(sent).toEqual({
			report_id: expect.stringMatching(/^fbr_/),
			delivery: "website",
			post_id: postId(101),
			confirm_url: `${FEEDBACK_SITE_URL}/feedback/confirm?id=${postId(101)}&exp=1&t=x`,
			confirm_expires_at: EXPIRES,
		});
		expect(website.calls).toHaveLength(1);
		const [call] = website.calls;
		expect(call?.url).toBe(POSTS_URL);
		// The web app shows the same post before the person sends it.
		expect(call?.body).toEqual(
			buildFeedbackPost({
				...report,
				author_name: "Ada Lovelace",
				host: new URL(ORIGIN).host,
				report_id: sent.report_id,
				attachments: [
					{ kind: "image", url: image.url },
					{ kind: "video", url: video.url },
				],
			}),
		);
		const body = JSON.stringify(call?.body);
		expect(body).not.toContain(ada.address);
		expect(body).not.toContain(ada.id);
		expect(await reportRow(sent.report_id)).toEqual({ status: "sent", post_id: postId(101) });
		// The attachments are now in the report, so a second report cannot use them.
		expect(
			await codeOf(ada.call("feedback.submit", { ...report, attachments: [{ id: image.id, token: image.token }] })),
		).toBe("not_found");
	});

	it("has no name when the person does not share it", async () => {
		await turnOn();
		const website = fakeWebsite();
		await ada.call("feedback.submit", { ...report, include: { name: false } });
		expect(website.calls[0]?.body.author_name).toBeNull();
		expect(JSON.stringify(website.calls[0]?.body)).not.toContain("Ada Lovelace");
	});

	it("fails when the website gives a link to a different page, so the web app never opens it", async () => {
		await turnOn();
		fakeWebsite(() =>
			Response.json(
				{ post_id: postId(1), confirm_url: "https://evil.example/feedback/confirm?id=1", expires_at: EXPIRES },
				{ status: 201 },
			),
		);
		expect(await codeOf(ada.call("feedback.submit", report))).toBe("unavailable");
	});

	it("can come only from a person, through REST or MCP, with feedback.write", async () => {
		await turnOn();
		const website = fakeWebsite();
		expect(await codeOf(bot.call("feedback.submit", report))).toBe("forbidden");
		// MCP does not list the tool for an agent, and a call to it fails.
		const { body: tools } = await mcp(bot.key, "tools/list");
		const names = ((tools?.result ?? { tools: [] }) as { tools: { name: string }[] }).tools.map((tool) => tool.name);
		expect(names).toContain("feedback_get_status");
		expect(names).not.toContain("feedback_submit");
		expect(
			(await mcp(bot.key, "tools/call", { name: "feedback_submit", arguments: report })).body?.result,
		).toBeUndefined();
		expect((await bot.call("feedback.get_status")).can_submit).toBe(false);
		const { api_key: narrow } = await admin.call("account.create_api_key", {
			principal_id: admin.id,
			label: "mail only",
			scopes: ["account.read", "mail.read"],
		});
		expect((await api(narrow.secret)("feedback.get_status", {})).can_submit).toBe(false);
		expect(await codeOf(api(narrow.secret)("feedback.submit", report))).toBe("forbidden");
		expect(website.calls).toEqual([]);
		const viaMcp = await callTool(ada.key, "feedback_submit", report);
		expect(viaMcp.isError).toBeFalsy();
		expect(viaMcp.structuredContent).toMatchObject({ delivery: "website", post_id: postId(101) });
	});

	it("fails as unavailable when the website fails, and the same key tries again", async () => {
		await turnOn();
		let status = 503;
		const website = fakeWebsite(() => (status === 201 ? created(7) : new Response("{}", { status })));
		const input = { ...report, idempotency_key: "retry-1" };
		expect(await codeOf(ada.call("feedback.submit", input))).toBe("unavailable");
		const failed = await env.DIRECTORY.prepare(
			"SELECT id, status FROM feedback_reports WHERE idempotency_key = 'retry-1'",
		).first<{ id: string; status: string }>();
		expect(failed?.status).toBe("failed");
		status = 201;
		const sent = await ada.call("feedback.submit", input);
		expect(sent).toMatchObject({ report_id: failed?.id, post_id: postId(7) });
		// The second request has the same report id, so the website can give the same post.
		expect(website.calls[1]?.body).toEqual(website.calls[0]?.body);
		// After success, the same key returns the same post and sends nothing more.
		expect(await ada.call("feedback.submit", input)).toEqual(sent);
		expect(website.calls).toHaveLength(2);
	});

	it("fails as unavailable when the website does not answer", async () => {
		await turnOn();
		fakeWebsite(() => {
			throw new DOMException("The operation timed out.", "TimeoutError");
		});
		expect(await codeOf(ada.call("feedback.submit", report))).toBe("unavailable");
	});

	it("stops at the limit of reports in one hour", async () => {
		await turnOn();
		const website = fakeWebsite();
		for (let i = 0; i < 5; i++) await ada.call("feedback.submit", report);
		expect(await codeOf(ada.call("feedback.submit", report))).toBe("rate_limited");
		expect(website.calls).toHaveLength(5);
		// The limit is for each person.
		expect((await admin.call("feedback.submit", report)).post_id).toBe(postId(106));
	});

	it("stops at the limit when the reports come at the same time", async () => {
		await turnOn();
		const website = fakeWebsite();
		const results = await Promise.all(Array.from({ length: 8 }, () => outcome(ada.call("feedback.submit", report))));
		expect(countOf(results, "ok")).toBe(5);
		expect(countOf(results, "rate_limited")).toBe(3);
		expect(website.calls).toHaveLength(5);
	});

	it("counts a failed report in the limit, and counts it again when the same key tries later", async () => {
		await turnOn();
		let status = 500;
		const website = fakeWebsite(() => (status === 201 ? created(9) : new Response("{}", { status })));
		const old = { ...report, idempotency_key: "old-1" };
		expect(await codeOf(ada.call("feedback.submit", old))).toBe("unavailable");
		// The failed report is now two hours old, so it is not in the current hour.
		await env.DIRECTORY.prepare("UPDATE feedback_reports SET created_at = ? WHERE idempotency_key = 'old-1'")
			.bind(Date.now() - 2 * 60 * 60 * 1000)
			.run();
		for (let i = 0; i < 4; i++) expect(await codeOf(ada.call("feedback.submit", report))).toBe("unavailable");
		// The same key tries again. Its row is the fifth report of this hour.
		status = 201;
		expect((await ada.call("feedback.submit", old)).post_id).toBe(postId(9));
		expect(await codeOf(ada.call("feedback.submit", report))).toBe("rate_limited");
		expect(website.calls).toHaveLength(6);
	});

	it("stops the tries of one key after three requests to the website", async () => {
		await turnOn();
		const website = fakeWebsite(() => new Response("{}", { status: 500 }));
		const input = { ...report, idempotency_key: "retry-many" };
		for (let i = 0; i < 3; i++) expect(await codeOf(ada.call("feedback.submit", input))).toBe("unavailable");
		expect(await codeOf(ada.call("feedback.submit", input))).toBe("rate_limited");
		expect(website.calls).toHaveLength(3);
	});

	it("gives conflict for a key whose report did not complete, also at the limit, and sends nothing", async () => {
		await turnOn();
		const website = fakeWebsite();
		// The person is at the limit of the hour. The key still gets conflict, because its post is possibly on the website.
		for (let i = 0; i < 5; i++) await ada.call("feedback.submit", report);
		// A Worker that stopped after the request to the website leaves a row in the state pending.
		const before = Date.now() - 10 * 60 * 1000;
		await env.DIRECTORY.prepare(
			`INSERT INTO feedback_reports (id, principal_id, kind, status, idempotency_key, created_at, updated_at)
			VALUES ('fbr_01JD3V0Y9XG8Q2W4E6R8T0Y2U4', ?, 'bug', 'pending', 'lost-1', ?, ?)`,
		)
			.bind(ada.id, before, before)
			.run();
		expect(await codeOf(ada.call("feedback.submit", { ...report, idempotency_key: "lost-1" }))).toBe("conflict");
		expect(website.calls).toHaveLength(5);
		expect((await reportRow("fbr_01JD3V0Y9XG8Q2W4E6R8T0Y2U4"))?.status).toBe("pending");
	});
});

describe("an attachment", () => {
	it("is a picture or a video from its bytes, never a different type", async () => {
		await turnOn();
		for (const content of [
			text("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"),
			text("<!doctype html><script>alert(1)</script>"),
			text("just text"),
		]) {
			expect(await codeOf(ada.call("feedback.upload_attachment", { name: "shot.png", content_base64: content }))).toBe(
				"invalid",
			);
		}
	});

	it("opens with no sign-in at its address, as a picture with the policy of a download", async () => {
		await turnOn();
		const image = await ada.call("feedback.upload_attachment", { content_base64: png() });
		expect(image.url).toBe(`${ORIGIN}/dl/feedback/${image.id}/${image.token}`);
		const res = await request(`/dl/feedback/${image.id}/${image.token}`);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("image/png");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("content-security-policy")).toContain("sandbox");
		expect(new Uint8Array(await res.arrayBuffer())[1]).toBe(0x50);
		// A wrong token and an unknown id get the same answer.
		const wrongToken = await request(`/dl/feedback/${image.id}/${"b".repeat(43)}`);
		const unknownId = await request(`/dl/feedback/fba_01JD3V0Y9XG8Q2W4E6R8T0Y2U4/${image.token}`);
		expect([wrongToken.status, unknownId.status]).toEqual([404, 404]);
		expect(await wrongToken.json()).toMatchObject({ code: "not_found", detail: "No attachment has that address." });
		// A row with no bytes in R2 gets the same answer.
		await env.BLOBS.delete(`feedback/${image.id}`);
		const noBytes = await request(`/dl/feedback/${image.id}/${image.token}`);
		const noBytesHead = await request(`/dl/feedback/${image.id}/${image.token}`, { method: "HEAD" });
		expect([noBytes.status, noBytesHead.status]).toEqual([404, 404]);
	});

	it("of a different person cannot go in a report", async () => {
		await turnOn();
		fakeWebsite();
		const image = await admin.call("feedback.upload_attachment", { content_base64: png() });
		expect(
			await codeOf(ada.call("feedback.submit", { ...report, attachments: [{ id: image.id, token: image.token }] })),
		).toBe("not_found");
		// The refused report makes no row, so it does not count in a limit.
		expect(await reportCount()).toBe(0);
	});

	it("cannot go in a report in its last hour before the cleanup", async () => {
		await turnOn();
		fakeWebsite();
		const image = await ada.call("feedback.upload_attachment", { content_base64: png() });
		await env.DIRECTORY.prepare("UPDATE feedback_attachments SET created_at = ? WHERE id = ?")
			.bind(Date.now() - 23.5 * 60 * 60 * 1000, image.id)
			.run();
		expect(
			await codeOf(ada.call("feedback.submit", { ...report, attachments: [{ id: image.id, token: image.token }] })),
		).toBe("not_found");
	});

	it("goes away at once when its owner or an admin removes it", async () => {
		await turnOn();
		const image = await ada.call("feedback.upload_attachment", { content_base64: png() });
		const path = `/dl/feedback/${image.id}/${image.token}`;
		const other = await createActor(owner, {
			kind: "human",
			display_name: "Grace Hopper",
			address: "grace@dock.test",
			password: PASSWORD,
		});
		expect(await other.call("feedback.delete_attachment", { attachment_id: image.id })).toEqual({ deleted: false });
		expect((await request(path)).status).toBe(200);
		expect(await admin.call("feedback.delete_attachment", { attachment_id: image.id })).toEqual({ deleted: true });
		expect((await request(path)).status).toBe(404);
		expect(await env.BLOBS.head(`feedback/${image.id}`)).toBeNull();
		const mine = await ada.call("feedback.upload_attachment", { content_base64: png() });
		expect(await ada.call("feedback.delete_attachment", { attachment_id: mine.id })).toEqual({ deleted: true });
	});

	it("stops at the limit of attachments that no report holds", async () => {
		await turnOn();
		for (let i = 0; i < 10; i++) await ada.call("feedback.upload_attachment", { content_base64: png() });
		expect(await codeOf(ada.call("feedback.upload_attachment", { content_base64: png() }))).toBe("rate_limited");
	});

	it("stops at the same limit when the uploads come at the same time", async () => {
		await turnOn();
		const results = await Promise.all(
			Array.from({ length: 12 }, () => outcome(ada.call("feedback.upload_attachment", { content_base64: png() }))),
		);
		expect(countOf(results, "ok")).toBe(10);
		expect(countOf(results, "rate_limited")).toBe(2);
		const rows = await env.DIRECTORY.prepare("SELECT COUNT(*) AS n FROM feedback_attachments").first<number>("n");
		expect(rows).toBe(10);
	});

	it("goes away after its time: 24 hours without a report, 180 days in a report", async () => {
		await turnOn();
		fakeWebsite();
		const old = await ada.call("feedback.upload_attachment", { content_base64: png() });
		const fresh = await ada.call("feedback.upload_attachment", { content_base64: png() });
		const sent = await ada.call("feedback.upload_attachment", { content_base64: png() });
		await ada.call("feedback.submit", { ...report, attachments: [{ id: sent.id, token: sent.token }] });
		const now = Date.now();
		await env.DIRECTORY.prepare("UPDATE feedback_attachments SET created_at = ? WHERE id = ?")
			.bind(now - 25 * 60 * 60 * 1000, old.id)
			.run();
		await runScheduled(env, now);
		expect((await request(`/dl/feedback/${old.id}/${old.token}`)).status).toBe(404);
		expect(await env.BLOBS.head(`feedback/${old.id}`)).toBeNull();
		expect((await request(`/dl/feedback/${fresh.id}/${fresh.token}`)).status).toBe(200);
		expect((await request(`/dl/feedback/${sent.id}/${sent.token}`)).status).toBe(200);
		await runScheduled(env, now + 181 * 24 * 60 * 60 * 1000);
		expect((await request(`/dl/feedback/${sent.id}/${sent.token}`)).status).toBe(404);
	});
});

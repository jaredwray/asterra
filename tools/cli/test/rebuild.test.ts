import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../src/cli.ts";
import { ADA, type Call, fakeInstance, TOKEN } from "./fake-instance.ts";
import { type FakeContext, fakeContext } from "./fakes.ts";

// `asterra restore --instance` against a fake new instance behind ctx.fetch. The snapshot comes from `asterra backup`
// of the fake instance of the backup tests, into a real repository in a temporary folder.

const SETUP = "setup-token-0123456789abcdef0123456789";

/** A new install where setup did not run: the routes of the rebuild with the setup token. */
function fakeNewInstance(options: { keyId?: string; migrations?: string[] } = {}) {
	const calls: Call[] = [];
	const failures = new Map<string, number[]>();
	const blobs = new Map<string, number>();
	const committedSources = new Set<string>();
	const begun = new Map<string, { kind: string; id: string; source: string; seqs: number[]; committed: boolean }>();
	const state = {
		directory: "empty" as "empty" | "has_accounts",
		rebuild: null as null | { snapshot_id: string; state: "staging" | "committed"; committed_at: string | null },
	};
	let snapshot = "";
	const json = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		const headers = init?.headers as Record<string, string>;
		if (headers.authorization !== `Bearer ${SETUP}`) return json({ code: "unauthenticated" }, 401);
		if (headers.origin !== undefined) return json({ code: "forbidden" }, 403);
		const body = method === "GET" ? Object.fromEntries(url.searchParams) : JSON.parse(String(init?.body ?? "{}"));
		const path = url.pathname;
		calls.push({ method, path, input: body });
		const status = failures.get(path)?.shift();
		if (status !== undefined) return json({ code: "internal", detail: "boom" }, status);
		if (path === "/auth/setup/rebuild") {
			return json({
				format_version: 1,
				d1_migrations: options.migrations ?? ["0001_a.sql"],
				encryption_key_id: options.keyId ?? "k1",
				kinds: [],
				excluded: [],
				...state,
			});
		}
		if (path === "/auth/setup/rebuild/objects") {
			if (state.directory !== "empty") return json({ code: "conflict" }, 409);
			if (body.kind === "directory") {
				snapshot = body.snapshot_id;
				state.rebuild = { snapshot_id: snapshot, state: "staging", committed_at: null };
			} else if (committedSources.has(body.source)) {
				return json({ restore_id: "rst_skip", already_restored: true });
			}
			const id = `rst_${begun.size + 1}`;
			begun.set(id, { kind: body.kind, id: body.id, source: body.source, seqs: [], committed: false });
			return json({ restore_id: id, already_restored: false });
		}
		const step = /^\/auth\/setup\/rebuild\/objects\/(rst_\d+)\/(rows|commit)$/.exec(path);
		if (step) {
			const restore = begun.get(step[1] as string);
			if (!restore) return json({ code: "not_found" }, 404);
			if (step[2] === "rows") {
				restore.seqs.push(body.seq);
				return json({ accepted_seq: body.seq });
			}
			restore.committed = true;
			if (restore.kind === "directory") {
				state.directory = "has_accounts";
				state.rebuild = { snapshot_id: snapshot, state: "committed", committed_at: "2026-12-06T00:00:00.000Z" };
			} else committedSources.add(restore.source);
			return json({
				tables: {},
				orphan_rows: restore.kind === "directory" ? 2 : 0,
				schema_version: 3,
				already_committed: false,
				revoked_tokens: restore.kind === "directory" ? 1 : 0,
				cleared_two_step: restore.kind === "directory" && body.lost_sealed_secrets ? 3 : 0,
			});
		}
		if (path === "/auth/setup/rebuild/blobs" && method === "GET") {
			const list = [...blobs].filter(([key]) => key.startsWith(body.prefix));
			return json({ blobs: list.map(([key, size]) => ({ key, size })), next_cursor: null });
		}
		if (path === "/auth/setup/rebuild/blobs" && method === "POST") {
			const bytes = Buffer.from(body.content_base64, "base64").length;
			if (body.part_number === undefined || body.complete !== undefined) {
				blobs.set(body.key, (body.part_number ?? 1) > 1 ? 9 * 1024 * 1024 : bytes);
			}
			return json({ key: body.key, size: bytes, upload_id: body.part_number ? "up1" : null, etag: "p" });
		}
		return json({ code: "not_found", detail: path }, 404);
	};
	return { fetch, calls, failures, blobs, begun, state };
}

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function contextFor(fetcher: (input: string | URL | Request, init?: RequestInit) => Promise<Response>, env = {}) {
	let clock = Date.UTC(2026, 11, 6, 3, 15, 0);
	return fakeContext({
		fetch: fetcher as typeof fetch,
		env: { ASTERRA_URL: "https://new.example.com", ASTERRA_TOKEN: TOKEN, ASTERRA_SETUP_TOKEN: SETUP, ...env },
		now: () => {
			clock += 1000;
			return clock;
		},
	});
}

async function asterra(ctx: FakeContext, argv: string[]): Promise<number> {
	return await run(argv, ctx.io, () => ctx);
}

/** A repository with one instance snapshot of the fake instance of the backup tests. */
async function backedUp(): Promise<string> {
	const dir = mkdtempSync(join(tmpdir(), "asterra-rebuild-"));
	dirs.push(dir);
	const repo = join(dir, "repo");
	const instance = fakeInstance();
	expect(await asterra(contextFor(instance.fetch), ["backup", "--repo", repo])).toBe(0);
	return repo;
}

const objectsOf = (target: ReturnType<typeof fakeNewInstance>) =>
	target.calls.filter((call) => call.path === "/auth/setup/rebuild/objects").map((call) => call.input.kind);

describe("asterra restore --instance", () => {
	it("puts the directory first, uploads the blobs of each object before its commit, and commits the directory last", async () => {
		const repo = await backedUp();
		const target = fakeNewInstance();
		const ctx = contextFor(target.fetch);
		expect(await asterra(ctx, ["restore", "--instance", "--repo", repo, "--yes"])).toBe(0);
		expect(objectsOf(target)).toEqual(["directory", "mailbox", "drive", "calendar", "principal", "document"]);
		const commits = target.calls.filter((call) => call.path.endsWith("/commit"));
		expect(commits.map((call) => call.input.kind)).toEqual([
			"mailbox",
			"drive",
			"calendar",
			"principal",
			"document",
			"directory",
		]);
		expect(commits.at(-1)?.input).toMatchObject({ encryption_key_id: "k1" });
		expect(commits.at(-1)?.input.lost_sealed_secrets).toBeUndefined();
		const doc = target.calls.find(
			(call) => call.path === "/auth/setup/rebuild/objects" && call.input.kind === "document",
		);
		expect(doc?.input).toMatchObject({ drive_id: ADA });
		for (const call of target.calls.filter((entry) => entry.path === "/auth/setup/rebuild/objects")) {
			expect(call.input.source).toMatch(/^\d{8}T\d{6}Z:[0-9a-f]{64}$/);
		}
		const directory = target.calls.find((call) => call.input.kind === "directory");
		expect(directory?.input.d1_migrations).toEqual(["0001_a.sql"]);

		// The blobs of the drive go up after the start of the drive and before its commit: 9 MiB in two parts.
		const index = (predicate: (call: Call) => boolean) => target.calls.findIndex(predicate);
		const driveBegin = index((call) => call.path === "/auth/setup/rebuild/objects" && call.input.kind === "drive");
		const driveBlob = index((call) => call.method === "POST" && String(call.input.key).startsWith(`drive/${ADA}/`));
		const driveCommit = index((call) => call.path.endsWith("/commit") && call.input.kind === "drive");
		expect(driveBlob).toBeGreaterThan(driveBegin);
		expect(driveBlob).toBeLessThan(driveCommit);
		expect([...target.blobs.keys()].sort()).toEqual([`drive/${ADA}/itm_1/ver_1`, `mail/raw/${ADA}/m1`]);

		const out = ctx.output();
		expect(out).toMatch(/Each person signs in again/);
		expect(out).toMatch(/Revoked 1 API tokens with backups.restore/);
		expect(out).toMatch(/The instance is live\. Delete the SETUP_TOKEN/);
		expect(ctx.errors()).toMatch(/the directory had 2 rows that point to rows/);

		// A second run against the live instance changes nothing.
		const again = contextFor(target.fetch);
		const before = target.calls.length;
		expect(await asterra(again, ["restore", "--instance", "--repo", repo, "--yes"])).toBe(0);
		expect(again.output()).toMatch(/already rebuilt from the snapshot/);
		expect(target.calls.slice(before).map((call) => call.path)).toEqual(["/auth/setup/rebuild"]);
	});

	it("resumes a cut run: it skips each object and blob that the instance has, and commits the directory", async () => {
		const repo = await backedUp();
		const target = fakeNewInstance();
		// The commit of the directory fails on each try of the first run.
		const directoryCommit = "/auth/setup/rebuild/objects/rst_1/commit";
		target.failures.set(directoryCommit, [500, 500, 500, 500]);
		const first = contextFor(target.fetch);
		expect(await asterra(first, ["restore", "--instance", "--repo", repo, "--yes"])).toBe(1);
		expect(target.state.directory).toBe("empty");
		const before = target.calls.length;
		const second = contextFor(target.fetch);
		expect(await asterra(second, ["restore", "--instance", "--repo", repo, "--yes"])).toBe(0);
		const later = target.calls.slice(before);
		expect(later.filter((call) => call.method === "POST" && call.path === "/auth/setup/rebuild/blobs")).toEqual([]);
		expect(later.filter((call) => call.path.endsWith("/rows")).map((call) => call.input.kind)).toEqual(["directory"]);
		expect(later.filter((call) => call.path.endsWith("/commit")).map((call) => call.input.kind)).toEqual(["directory"]);
		expect(second.output()).toMatch(/\(5 from an earlier run\)/);
		expect(target.state.directory).toBe("has_accounts");
	});

	it("refuses before any change: other flags, no setup token, an instance with accounts, other migrations or another key", async () => {
		const repo = await backedUp();
		const refused = async (target: ReturnType<typeof fakeNewInstance>, argv: string[], env = {}) => {
			const ctx = contextFor(target.fetch, env);
			expect(await asterra(ctx, ["restore", "--instance", "--repo", repo, "--yes", ...argv])).toBe(1);
			expect(objectsOf(target)).toEqual([]);
			return ctx.errors();
		};
		expect(await refused(fakeNewInstance(), ["--user", "ada@example.com"])).toMatch(/does not go with --user/);
		expect(await refused(fakeNewInstance(), ["--no-safety-backup"])).toMatch(/--no-safety-backup/);
		expect(await refused(fakeNewInstance(), [], { ASTERRA_SETUP_TOKEN: "" })).toMatch(/Set ASTERRA_SETUP_TOKEN/);
		expect(await refused(fakeNewInstance(), [], { ASTERRA_SETUP_TOKEN: "wrong-token" })).toMatch(
			/Check ASTERRA_SETUP_TOKEN/,
		);
		const used = fakeNewInstance();
		used.state.directory = "has_accounts";
		expect(await refused(used, [])).toMatch(/has accounts/);
		expect(await refused(fakeNewInstance({ migrations: ["0001_a.sql", "0002_b.sql"] }), [])).toMatch(
			/Install the release of the snapshot, rebuild, then upgrade/,
		);
		expect(await refused(fakeNewInstance({ keyId: "k2" }), [])).toMatch(/--lost-encryption-key/);
		// The objects of a rebuild of a different snapshot would keep their data and their hold.
		const started = fakeNewInstance();
		started.state.rebuild = { snapshot_id: "20200101T000000Z", state: "staging", committed_at: null };
		expect(await refused(started, [])).toMatch(/Finish it with --snapshot 20200101T000000Z/);
		const user = contextFor(fakeNewInstance().fetch);
		expect(await asterra(user, ["restore", "--user", "ada@example.com", "--lost-encryption-key", "--repo", repo])).toBe(
			1,
		);
		expect(user.errors()).toMatch(/--lost-encryption-key goes only with --instance/);
		const noTerminal = fakeNewInstance();
		const ctx = contextFor(noTerminal.fetch);
		expect(await asterra(ctx, ["restore", "--instance", "--repo", repo])).toBe(1);
		expect(ctx.errors()).toMatch(/Without a terminal, give --yes/);
		expect(objectsOf(noTerminal)).toEqual([]);
	});

	it("trusts the mark of a commit only on an instance with accounts", async () => {
		const repo = await backedUp();
		const first = fakeNewInstance();
		expect(await asterra(contextFor(first.fetch), ["restore", "--instance", "--repo", repo, "--yes"])).toBe(0);
		// The directory went empty after the commit (a reset of setup), and the mark of the commit stayed.
		const emptied = fakeNewInstance();
		emptied.state.rebuild = first.state.rebuild;
		const ctx = contextFor(emptied.fetch);
		expect(await asterra(ctx, ["restore", "--instance", "--repo", repo, "--yes"])).toBe(0);
		expect(ctx.output()).not.toMatch(/already rebuilt/);
		expect(ctx.output()).toMatch(/The instance is live/);
		expect(emptied.state.directory).toBe("has_accounts");
	});

	it("rebuilds with a lost ENCRYPTION_KEY only with --lost-encryption-key, and says what to do again", async () => {
		const repo = await backedUp();
		const target = fakeNewInstance({ keyId: "k2" });
		const ctx = contextFor(target.fetch);
		expect(await asterra(ctx, ["restore", "--instance", "--lost-encryption-key", "--repo", repo, "--yes"])).toBe(0);
		const commit = target.calls.filter((call) => call.path.endsWith("/commit")).at(-1);
		expect(commit?.input).toMatchObject({ kind: "directory", encryption_key_id: "k1", lost_sealed_secrets: true });
		expect(ctx.errors()).toMatch(/Two-step verification goes off/);
		expect(ctx.output()).toMatch(/Turned off two-step verification for 3 people/);
	});
});

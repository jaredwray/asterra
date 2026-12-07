import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackupRecord } from "../src/backup/api.ts";
import { run } from "../src/cli.ts";
import { batches } from "../src/commands/restore.ts";
import { type FakeContext, fakeContext, scripted } from "./fakes.ts";

// The backup commands against a fake instance behind ctx.fetch, with a real repository in a temporary folder.

const TOKEN = "ast_secret_token_value_0123456789";
const ADA = "prn_ada";

interface Call {
	method: string;
	path: string;
	input: Record<string, unknown>;
}

/** A fake instance with the backup operations: one person with a mailbox, a drive with one doc, and a calendar. */
function fakeInstance() {
	const calls: Call[] = [];
	const failures = new Map<string, number[]>();
	// Listed, but deleted before the copy: the export or the read gives 404.
	const vanished = new Set<string>();
	// Objects that change after their first page, and how many more times. A page with a cursor then gets a conflict.
	const changing = new Map<string, number>();
	// Blobs that change after their first part: the new version.
	const changeAfterFirstPart = new Map<string, { bytes: Buffer; etag: string }>();
	const blobs = new Map<string, { bytes: Buffer; etag: string }>([
		[`mail/raw/${ADA}/m1`, { bytes: Buffer.from("From: a\r\n\r\nsecret mail body"), etag: "e1" }],
		[`drive/${ADA}/itm_1/ver_1`, { bytes: Buffer.alloc(9 * 1024 * 1024, 7), etag: "e2" }],
	]);
	const rows = (table: string, count: number) => ({
		t: "rows",
		table,
		columns: ["id", "text"],
		rows: Array.from({ length: count }, (_, i) => [i, `${table} row ${i} secret`]),
	});
	const records = (kind: string, id: string) => [
		{ t: "header", format: 1, kind, id, schema_version: 3, exported_at: "2026-12-04T00:00:00.000Z" },
		{
			t: "ddl",
			items: [{ type: "table", name: "t", tbl_name: "t", sql: "CREATE TABLE t (id INTEGER PRIMARY KEY, text TEXT)" }],
		},
		rows("t", kind === "mailbox" ? 40 : 2),
		{ t: "end", tables: { t: kind === "mailbox" ? 40 : 2 } },
	];
	const object = (kind: string, id: string, extra: Record<string, unknown> = {}) => ({
		kind,
		id,
		owner_id: kind === "directory" ? null : ADA,
		parent: null,
		has_children: false,
		blob_prefixes: kind === "mailbox" ? [`mail/raw/${id}/`] : kind === "drive" ? [`drive/${id}/`] : [],
		...extra,
	});
	const restores: { kind: string; id: string; seqs: number[]; committed: boolean; driveId?: unknown }[] = [];
	const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
		new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
	const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		const headers = init?.headers as Record<string, string>;
		if (headers.authorization !== `Bearer ${TOKEN}`) return json({ code: "unauthenticated" }, 401);
		const body = method === "GET" ? Object.fromEntries(url.searchParams) : JSON.parse(String(init?.body ?? "{}"));
		calls.push({ method, path: url.pathname, input: body });
		const failing = failures.get(url.pathname);
		const status = failing?.shift();
		if (status !== undefined)
			return json({ code: "internal", detail: "boom" }, status, status === 429 ? { "retry-after": "2" } : {});
		const path = url.pathname;
		if (path === "/api/v1/backups/instance") {
			return json({
				format_version: 1,
				d1_migrations: ["0001_a.sql"],
				encryption_key_id: "k1",
				kinds: [],
				excluded: [],
			});
		}
		if (path === "/api/v1/backups/objects") {
			if (body.parent === `drive:${ADA}`) {
				return json({
					objects: [object("document", "itm_doc", { parent: `drive:${ADA}` })],
					owners: [],
					next_cursor: null,
				});
			}
			const owners = [{ id: ADA, kind: "human", name: "Ada", addresses: ["ada@example.com"], deleted: false }];
			const mine = ["mailbox", "drive", "calendar", "principal"].map((kind) =>
				object(kind, ADA, { has_children: kind === "drive" }),
			);
			if (body.principal_id === ADA) return json({ objects: mine, owners, next_cursor: null });
			if (body.cursor === undefined)
				return json({ objects: [object("directory", "directory")], owners: [], next_cursor: "p2" });
			return json({ objects: mine, owners, next_cursor: null });
		}
		if (path === "/api/v1/backups/objects/export") {
			if (vanished.has(`${body.kind}:${body.id}`)) return json({ code: "not_found" }, 404);
			const left = changing.get(`${body.kind}:${body.id}`) ?? 0;
			if (body.cursor !== undefined && left > 0 && body.allow_changes !== true) {
				changing.set(`${body.kind}:${body.id}`, left - 1);
				return json({ code: "conflict", detail: "The object changed during its export." }, 409);
			}
			const all = records(body.kind, body.id);
			// Two pages: the header and the schema, then the rest.
			if (body.cursor === undefined) return json({ records: all.slice(0, 2), next_cursor: "c1", untrusted: true });
			return json({ records: all.slice(2), next_cursor: null, untrusted: true });
		}
		if (path === "/api/v1/backups/blobs" && method === "GET") {
			const list = [...blobs].filter(([key]) => key.startsWith(body.prefix));
			return json({ blobs: list.map(([key, b]) => ({ key, size: b.bytes.length, etag: b.etag })), next_cursor: null });
		}
		if (path === "/api/v1/backups/blobs/content") {
			const blob = blobs.get(body.key);
			if (!blob || vanished.has(body.key)) return json({ code: "not_found" }, 404);
			if (body.etag !== undefined && body.etag !== blob.etag) return json({ code: "conflict" }, 409);
			const offset = Number(body.offset ?? 0);
			const part = blob.bytes.subarray(offset, offset + 8 * 1024 * 1024);
			const next = changeAfterFirstPart.get(body.key);
			if (next && offset === 0) {
				changeAfterFirstPart.delete(body.key);
				blobs.set(body.key, next);
			}
			return json({
				key: body.key,
				size: blob.bytes.length,
				etag: blob.etag,
				offset,
				content_base64: part.toString("base64"),
			});
		}
		if (path === "/api/v1/backups/blobs" && method === "POST") {
			const bytes = Buffer.from(body.content_base64, "base64");
			uploads.push({
				key: body.key,
				bytes: bytes.length,
				part: body.part_number,
				complete: body.complete !== undefined,
			});
			const sent = [...(parts.get(body.key) ?? []), bytes];
			parts.set(body.key, sent);
			if (body.part_number === undefined || body.complete !== undefined) {
				parts.delete(body.key);
				const lost = lostComplete.get(body.key);
				lostComplete.delete(body.key);
				blobs.set(body.key, { bytes: lost ?? Buffer.concat(sent), etag: "new" });
				// The instance completed the upload, but the answer got lost: the retry finds no upload.
				if (lost !== undefined) return json({ code: "conflict", detail: "No upload has that id." }, 409);
			}
			return json({
				key: body.key,
				size: bytes.length,
				upload_id: body.part_number ? "up1" : null,
				etag: `p${body.part_number}`,
			});
		}
		if (path === "/api/v1/backups/restores") {
			if (vanished.has(`restore:${body.kind}:${body.id}`)) return json({ code: "not_found" }, 404);
			restores.push({ kind: body.kind, id: body.id, seqs: [], committed: false, driveId: body.drive_id });
			return json({ restore_id: `rst_${restores.length}` });
		}
		const rowsMatch = /^\/api\/v1\/backups\/restores\/rst_(\d+)\/(rows|commit)$/.exec(path);
		if (rowsMatch) {
			const restore = restores[Number(rowsMatch[1]) - 1];
			if (!restore) return json({ code: "not_found" }, 404);
			if (rowsMatch[2] === "rows") restore.seqs.push(body.seq);
			else restore.committed = true;
			return json(
				rowsMatch[2] === "rows"
					? { accepted_seq: body.seq }
					: { tables: {}, orphan_rows: 0, schema_version: 3, already_committed: false },
			);
		}
		return json({ code: "not_found", detail: path }, 404);
	};
	const uploads: { key: string; bytes: number; part?: number; complete: boolean }[] = [];
	const parts = new Map<string, Buffer[]>();
	// Uploads whose complete call gets a conflict, and the bytes that the instance then has under the key.
	const lostComplete = new Map<string, Buffer>();
	return { fetch, calls, failures, vanished, changing, changeAfterFirstPart, blobs, restores, uploads, lostComplete };
}

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function newRepoDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "asterra-backup-"));
	dirs.push(dir);
	return join(dir, "repo");
}

function context(
	instance: ReturnType<typeof fakeInstance>,
	env: Record<string, string> = {},
	overrides = {},
): FakeContext {
	let clock = Date.UTC(2026, 11, 4, 3, 15, 0);
	return fakeContext({
		fetch: instance.fetch as typeof fetch,
		env: { ASTERRA_URL: "https://work.example.com", ASTERRA_TOKEN: TOKEN, ...env },
		now: () => {
			clock += 1000;
			return clock;
		},
		...overrides,
	});
}

async function asterra(ctx: FakeContext, argv: string[]): Promise<number> {
	return await run(argv, ctx.io, () => ctx);
}

/** Every file of a folder, as paths below it. */
function filesOf(dir: string): string[] {
	return (readdirSync(dir, { recursive: true, withFileTypes: true }) as import("node:fs").Dirent[])
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
		.sort();
}

describe("asterra backup", () => {
	it("writes a snapshot with each object and blob, and its manifest, and warns that the repository is plain", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		const ctx = context(instance);
		expect(await asterra(ctx, ["backup", "--repo", repo])).toBe(0);
		expect(ctx.errors()).toMatch(/warning: this repository is not encrypted/);
		const files = filesOf(repo);
		const snapshot = files.find((file) => file.endsWith("manifest.json"))?.split("/")[1];
		expect(snapshot).toMatch(/^20261204T0315\d\dZ$/);
		expect(files).toEqual(
			expect.arrayContaining([
				"asterra-backup.json",
				`snapshots/${snapshot}/objects/directory/directory.ndjson.gz`,
				`snapshots/${snapshot}/objects/mailbox/${ADA}.ndjson.gz`,
				`snapshots/${snapshot}/objects/document/itm_doc.ndjson.gz`,
				`snapshots/${snapshot}/blobs.ndjson.gz`,
			]),
		);
		expect(files.filter((file) => file.startsWith("blobs/"))).toHaveLength(2);
		expect(files).not.toContain("lock");
		const manifest = JSON.parse(readFileSync(join(repo, `snapshots/${snapshot}/manifest.json`), "utf8"));
		expect(manifest).toMatchObject({ format: 1, scope: { type: "instance" }, blob_index: { count: 2 } });
		expect(manifest.objects.map((o: { kind: string }) => o.kind)).toEqual([
			"directory",
			"mailbox",
			"drive",
			"calendar",
			"principal",
			"document",
		]);
		expect(ctx.output()).toMatch(/6 objects, 2 blobs \(2 new/);
		expect(ctx.output() + ctx.errors()).not.toContain(TOKEN);

		// A second backup copies no blob that the repository has. The 9 MiB blob came in two parts.
		const reads = () => instance.calls.filter((call) => call.path === "/api/v1/backups/blobs/content").length;
		expect(reads()).toBe(3);
		const second = context(instance);
		expect(await asterra(second, ["backup", "--repo", repo])).toBe(0);
		expect(second.output()).toMatch(/2 blobs \(0 new/);
		expect(reads()).toBe(3);
		expect(second.errors()).not.toMatch(/other users/);

		// A copy of a plain repository with open modes, for example from a NAS, gets a warning.
		chmodSync(repo, 0o755);
		const copied = context(instance);
		expect(await asterra(copied, ["backup", "list", "--repo", repo])).toBe(0);
		expect(copied.errors()).toMatch(/is not encrypted, and other users of this computer can open it/);
	});

	it("encrypts a new repository with a passphrase, and keeps no plain text of the data in it", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		const ctx = context(instance, { ASTERRA_BACKUP_PASSPHRASE: "correct horse battery staple" });
		expect(await asterra(ctx, ["backup", "--repo", repo])).toBe(0);
		expect(ctx.errors()).toBe("");
		for (const file of filesOf(repo)) {
			const bytes = readFileSync(join(repo, file));
			expect(bytes.includes("secret"), file).toBe(false);
			if (file !== "asterra-backup.json") expect(file.endsWith(".enc"), file).toBe(true);
		}
		expect(
			await asterra(context(instance, { ASTERRA_BACKUP_PASSPHRASE: "correct horse battery staple" }), [
				"backup",
				"verify",
				"--repo",
				repo,
			]),
		).toBe(0);
		// The repository refuses a run without the passphrase, and a wrong one.
		const without = context(instance);
		expect(await asterra(without, ["backup", "list", "--repo", repo])).toBe(1);
		expect(without.errors()).toMatch(/is encrypted/);
		const wrong = context(instance, { ASTERRA_BACKUP_PASSPHRASE: "wrong" });
		expect(await asterra(wrong, ["backup", "--repo", repo])).toBe(1);
		expect(wrong.errors()).toMatch(/passphrase is not the passphrase/);
		// A passphrase file gives the same key.
		const file = join(repo, "..", "pass.txt");
		writeFileSync(file, "correct horse battery staple\n");
		expect(await asterra(context(instance), ["backup", "list", "--repo", repo, "--passphrase-file", file])).toBe(0);
	});

	it("retries a 429 and a 5xx, and writes no snapshot when the instance keeps failing", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		instance.failures.set("/api/v1/backups/objects/export", [429, 503]);
		const ctx = context(instance);
		expect(await asterra(ctx, ["backup", "--repo", repo])).toBe(0);
		const good = filesOf(repo).filter((file) => file.endsWith("manifest.json"));
		expect(good).toHaveLength(1);

		instance.failures.set("/api/v1/backups/blobs", [500, 500, 500, 500]);
		const failed = context(instance);
		expect(await asterra(failed, ["backup", "--repo", repo])).toBe(1);
		expect(failed.errors()).toMatch(/failed after 4 tries/);
		expect(failed.errors()).not.toContain(TOKEN);
		// The earlier snapshot stays, and the failed run leaves no folder and no lock.
		expect(
			filesOf(repo)
				.filter((file) => file.startsWith("snapshots/"))
				.map((file) => file.split("/")[1]),
		).toEqual(expect.arrayContaining([good[0]?.split("/")[1]]));
		expect(readdirSync(join(repo, "snapshots"))).toHaveLength(1);
		expect(filesOf(repo)).not.toContain("lock");
	});

	it("notes an object and a blob that somebody deleted during the backup, and writes the snapshot", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		instance.vanished.add(`calendar:${ADA}`);
		instance.vanished.add(`mail/raw/${ADA}/m1`);
		const ctx = context(instance);
		expect(await asterra(ctx, ["backup", "--repo", repo])).toBe(0);
		expect(ctx.output()).toMatch(/5 objects, 1 blobs/);
		expect(ctx.output()).toMatch(/2 objects or blobs were deleted during the backup/);
		expect(await asterra(context(instance), ["backup", "verify", "--repo", repo])).toBe(0);
	});

	it("reads an object again when it changed between its pages, and marks an object that does not stop changing", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		// The mailbox changes twice, and then stays: the third try is one consistent state.
		instance.changing.set(`mailbox:${ADA}`, 2);
		// The calendar never stops changing: the last try reads it with allow_changes.
		instance.changing.set(`calendar:${ADA}`, Number.POSITIVE_INFINITY);
		// The 9 MiB blob changes after its first part: the CLI reads the new version from the start.
		const changed = Buffer.alloc(9 * 1024 * 1024, 8);
		instance.changeAfterFirstPart.set(`drive/${ADA}/itm_1/ver_1`, { bytes: changed, etag: "e2b" });
		const ctx = context(instance);
		expect(await asterra(ctx, ["backup", "--repo", repo])).toBe(0);
		expect(ctx.errors()).toMatch(/1 objects kept changing during the backup.*calendar prn_ada/);
		const [snapshot] = readdirSync(join(repo, "snapshots"));
		const manifest = JSON.parse(readFileSync(join(repo, "snapshots", snapshot as string, "manifest.json"), "utf8"));
		const consistency = Object.fromEntries(
			manifest.objects.map((o: { kind: string; consistent?: boolean }) => [o.kind, o.consistent ?? true]),
		);
		// The directory export has two pages and no change stamp, so the manifest cannot call it consistent.
		expect(consistency).toMatchObject({ mailbox: true, calendar: false, directory: false });
		const exports = instance.calls.filter((call) => call.path === "/api/v1/backups/objects/export");
		expect(exports.filter((call) => call.input.kind === "mailbox" && call.input.cursor === undefined)).toHaveLength(3);
		// The blob in the snapshot is the new version, whole, with its etag: no mix of two versions.
		const index = gunzipSync(readFileSync(join(repo, manifest.blob_index.file))).toString("utf8");
		const entry = index
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { key: string; etag: string; file: string })
			.find((blob) => blob.key === `drive/${ADA}/itm_1/ver_1`);
		expect(entry?.etag).toBe("e2b");
		expect(readFileSync(join(repo, entry?.file as string)).equals(changed)).toBe(true);
		expect(await asterra(context(instance), ["backup", "verify", "--repo", repo])).toBe(0);
		// A restore warns about the object that kept changing.
		const restoring = context(instance);
		expect(await asterra(restoring, ["restore", "--repo", repo, "--user", "ada@example.com", "--yes"])).toBe(0);
		expect(restoring.errors()).toMatch(/the calendar prn_ada kept changing during its backup/);
	});

	it("takes over the lock of a run on this computer that stopped", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		expect(await asterra(context(instance), ["backup", "--repo", repo])).toBe(0);
		// The process of the earlier run is not there any more.
		const pid = spawnSync(process.execPath, ["-e", ""]).pid;
		writeFileSync(join(repo, "lock"), JSON.stringify({ pid, host: hostname(), at: "2026-12-04T00:00:00Z" }));
		expect(await asterra(context(instance), ["backup", "list", "--repo", repo])).toBe(0);
		expect(await asterra(context(instance), ["backup", "prune", "--repo", repo, "--keep", "1"])).toBe(0);
		expect(filesOf(repo)).not.toContain("lock");
		// A lock of a different computer stays while its run touches it.
		writeFileSync(join(repo, "lock"), JSON.stringify({ pid, host: "other-host", at: "2026-12-04T00:00:00Z" }));
		const blocked = context(instance);
		expect(await asterra(blocked, ["backup", "prune", "--repo", repo, "--keep", "1"])).toBe(1);
		expect(blocked.errors()).toMatch(/holds the lock/);
		// A run in a container that stopped never touches its lock again. After 6 hours, a new run takes it over.
		const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
		utimesSync(join(repo, "lock"), old, old);
		expect(await asterra(context(instance), ["backup", "prune", "--repo", repo, "--keep", "1"])).toBe(0);
		expect(filesOf(repo).filter((file) => file.startsWith("lock"))).toEqual([]);
	});

	it("stops a run whose lock a different run took over, and keeps the lock of that run", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		const other = `${JSON.stringify({ pid: 1, host: "other-host", at: "2026-12-04T09:00:00Z", id: "other" })}\n`;
		let taken = false;
		const fetch = async (input: string | URL | Request, init?: RequestInit) => {
			// This run is paused for hours, and a run in a different container takes over its lock.
			if (!taken && String(input).endsWith("/backups/objects/export")) {
				taken = true;
				writeFileSync(join(repo, "lock"), other);
			}
			return await instance.fetch(input, init);
		};
		const ctx = context({ ...instance, fetch } as never);
		expect(await asterra(ctx, ["backup", "--repo", repo])).toBe(1);
		expect(ctx.errors()).toMatch(/A different run took over the lock/);
		expect(readFileSync(join(repo, "lock"), "utf8")).toBe(other);
		// The run removes its own incomplete snapshot, and no temporary file stays.
		expect(readdirSync(join(repo, "snapshots"))).toEqual([]);
		expect(filesOf(repo).filter((file) => file.includes(".tmp-"))).toEqual([]);
	});

	it("never replaces a blob file that a different run put into the repository during the copy", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		const env = { ASTERRA_BACKUP_PASSPHRASE: "correct horse battery staple" };
		expect(await asterra(context(instance, env), ["backup", "--repo", repo])).toBe(0);
		// The larger blob file is the 9 MiB drive file, in two parts. The second run does not see it at its check, and
		// the file comes back while the second run reads the second part.
		const [drive] = filesOf(repo)
			.filter((file) => file.startsWith("blobs/"))
			.sort((a, b) => readFileSync(join(repo, b)).length - readFileSync(join(repo, a)).length);
		const path = join(repo, drive as string);
		const bytes = readFileSync(path);
		renameSync(path, `${path}.aside`);
		let back = false;
		const fetch = async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			if (!back && url.pathname.endsWith("/blobs/content") && url.searchParams.get("offset") !== "0") {
				back = true;
				renameSync(`${path}.aside`, path);
			}
			return await instance.fetch(input, init);
		};
		expect(await asterra(context({ ...instance, fetch } as never, env), ["backup", "--repo", repo])).toBe(0);
		// The encrypted copy of the second run has different bytes. The file of the first run stays.
		expect(readFileSync(path).equals(bytes)).toBe(true);
		const manifests = filesOf(repo).filter((file) => file.endsWith("manifest.json.enc"));
		expect(manifests).toHaveLength(2);
		for (const manifest of manifests) {
			const ctx = context(instance, env);
			const id = manifest.split("/")[1] as string;
			expect(await asterra(ctx, ["backup", "verify", "--repo", repo, "--snapshot", id]), ctx.errors()).toBe(0);
		}
	});

	it("removes the snapshot in progress and the lock when SIGINT stops the run", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => {
			throw new Error(`exit ${code}`);
		}) as never);
		let stopped: (files: string[]) => void = () => {};
		const afterSignal = new Promise<string[]>((resolve) => {
			stopped = resolve;
		});
		let exports = 0;
		let before: string[] = [];
		let code = "";
		const fetch = async (input: string | URL | Request, init?: RequestInit) => {
			if (exports >= 3) return await new Promise<Response>(() => {});
			// Ctrl-C during the export of the second object. The process ends there, so the run never goes on.
			if (String(input).endsWith("/backups/objects/export") && ++exports === 3) {
				before = filesOf(repo);
				try {
					process.emit("SIGINT", "SIGINT");
				} catch (error) {
					code = (error as Error).message;
				}
				stopped(filesOf(repo));
				return await new Promise<Response>(() => {});
			}
			return await instance.fetch(input, init);
		};
		void asterra(context({ ...instance, fetch } as never), ["backup", "--repo", repo]);
		const files = await afterSignal;
		exit.mockRestore();
		expect(code).toBe("exit 130");
		expect(before.filter((file) => file.startsWith("snapshots/"))).not.toEqual([]);
		expect(before).toContain("lock");
		expect(files.filter((file) => file.startsWith("snapshots/") || file === "lock")).toEqual([]);
	});

	it("refuses a missing token, a missing repository and a second run that holds the lock", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		const noToken = context(instance, { ASTERRA_TOKEN: "" });
		expect(await asterra(noToken, ["backup", "--repo", repo])).toBe(1);
		expect(noToken.errors()).toMatch(/ASTERRA_TOKEN/);
		const noRepo = context(instance);
		expect(await asterra(noRepo, ["backup"])).toBe(1);
		expect(noRepo.errors()).toMatch(/--repo/);
		expect(await asterra(context(instance), ["backup", "--repo", repo])).toBe(0);
		writeFileSync(join(repo, "lock"), "{}");
		const locked = context(instance);
		expect(await asterra(locked, ["backup", "--repo", repo])).toBe(1);
		expect(locked.errors()).toMatch(/holds the lock/);
	});
});

describe("asterra backup verify, list and prune", () => {
	it("finds a changed byte and a missing blob, hides an incomplete snapshot, and prunes old snapshots and their blobs", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		for (let i = 0; i < 2; i++) expect(await asterra(context(instance), ["backup", "--repo", repo])).toBe(0);
		const ids = readdirSync(join(repo, "snapshots")).sort();
		expect(ids).toHaveLength(2);

		const ok = context(instance);
		expect(await asterra(ok, ["backup", "verify", "--repo", repo])).toBe(0);
		expect(ok.output()).toMatch(/is good: 6 objects and 2 blobs/);

		// A folder without a manifest is not a snapshot.
		mkdirSync(join(repo, "snapshots", "20261201T000000Z"));
		const listed = context(instance);
		expect(await asterra(listed, ["backup", "list", "--repo", repo])).toBe(0);
		expect(listed.output().trim().split("\n")).toHaveLength(3);

		const mailbox = join(repo, "snapshots", ids[1] as string, "objects", "mailbox", `${ADA}.ndjson.gz`);
		const bytes = readFileSync(mailbox);
		bytes.writeUInt8(bytes.readUInt8(bytes.length - 3) ^ 1, bytes.length - 3);
		writeFileSync(mailbox, bytes);
		const blobFile = filesOf(repo).find((file) => file.startsWith("blobs/")) as string;
		rmSync(join(repo, blobFile));
		const bad = context(instance);
		expect(await asterra(bad, ["backup", "verify", "--repo", repo])).toBe(1);
		expect(bad.errors()).toMatch(/SHA-256 does not match/);
		expect(bad.errors()).toMatch(/is missing/);
		expect(bad.errors()).toMatch(/has 2 problems/);

		// A blob that only the old snapshot used goes with it.
		instance.blobs.delete(`mail/raw/${ADA}/m1`);
		instance.blobs.set(`mail/raw/${ADA}/m2`, { bytes: Buffer.from("new mail"), etag: "e3" });
		expect(await asterra(context(instance), ["backup", "--repo", repo, "--keep", "1"])).toBe(0);
		expect(readdirSync(join(repo, "snapshots"))).toHaveLength(1);
		expect(filesOf(repo).filter((file) => file.startsWith("blobs/"))).toHaveLength(2);
		expect(await asterra(context(instance), ["backup", "verify", "--repo", repo])).toBe(0);

		// --keep counts instance snapshots, so a newer user snapshot does not push out the last instance snapshot.
		const instanceId = readdirSync(join(repo, "snapshots"))[0];
		const later = (minutes: number) => {
			let clock = Date.UTC(2026, 11, 4, 3, 15 + minutes, 0);
			return context(instance, {}, { now: () => (clock += 1000) });
		};
		expect(await asterra(later(10), ["backup", "--repo", repo, "--user", "ada@example.com"])).toBe(0);
		const pruned = later(20);
		expect(await asterra(pruned, ["backup", "prune", "--repo", repo, "--keep", "1"])).toBe(0);
		expect(pruned.output()).toMatch(/Kept 2 snapshots\. Removed 0 snapshots/);
		expect(readdirSync(join(repo, "snapshots"))).toContain(instanceId);

		// A prune does not follow a symbolic link out of the repository, so it deletes nothing outside it.
		const outside = join(repo, "..", "outside-blobs");
		renameSync(join(repo, "blobs"), outside);
		symlinkSync(outside, join(repo, "blobs"));
		const before = filesOf(outside);
		const linked = later(30);
		expect(await asterra(linked, ["backup", "prune", "--repo", repo, "--keep", "1"])).toBe(1);
		expect(linked.errors()).toMatch(/names a file outside the repository/);
		expect(filesOf(outside)).toEqual(before);
	});
});

describe("asterra restore", () => {
	async function backedUp() {
		const instance = fakeInstance();
		const repo = newRepoDir();
		expect(await asterra(context(instance), ["backup", "--repo", repo])).toBe(0);
		return { instance, repo };
	}

	it("writes a safety snapshot, uploads the missing blobs in parts, then restores mail, drive, docs and calendar in order", async () => {
		const { instance, repo } = await backedUp();
		instance.blobs.delete(`drive/${ADA}/itm_1/ver_1`);
		const ctx = context(instance);
		expect(await asterra(ctx, ["restore", "--repo", repo, "--user", "Ada@Example.com", "--yes"])).toBe(0);
		expect(ctx.output()).toMatch(/Wrote the safety snapshot/);
		expect(readdirSync(join(repo, "snapshots"))).toHaveLength(2);
		// The safety snapshot has only the objects of Ada.
		const safetyCall = instance.calls.find((call) => call.input.principal_id === ADA);
		expect(safetyCall).toBeDefined();

		// 9 MiB goes in two parts; the mail blob is still on the instance.
		expect(instance.uploads.map((upload) => [upload.key, upload.part, upload.complete])).toEqual([
			[`drive/${ADA}/itm_1/ver_1`, 1, false],
			[`drive/${ADA}/itm_1/ver_1`, 2, true],
		]);
		expect(instance.restores.map((restore) => [restore.kind, restore.committed])).toEqual([
			["mailbox", true],
			["drive", true],
			["document", true],
			["calendar", true],
		]);
		expect(instance.restores[2]?.driveId).toBe(ADA);
		for (const restore of instance.restores) expect(restore.seqs[0]).toBe(1);
		// The blobs of the drive go up after the start of its restore and before its commit, so no restored row
		// points to a blob that the instance does not have.
		const driveBegin = instance.calls.findIndex(
			(call) => call.path === "/api/v1/backups/restores" && call.input.kind === "drive",
		);
		const driveCommit = instance.calls.findIndex(
			(call) => call.path.endsWith("/commit") && call.input.kind === "drive",
		);
		const uploads = instance.calls.flatMap((call, index) =>
			call.path === "/api/v1/backups/blobs" && call.method === "POST" ? [index] : [],
		);
		expect(uploads).toHaveLength(2);
		for (const upload of uploads) {
			expect(upload).toBeGreaterThan(driveBegin);
			expect(upload).toBeLessThan(driveCommit);
		}

		// A second try uses the same instance snapshot, not the safety snapshot of the first try.
		const used = (out: string) => /from the snapshot (\S+)\./.exec(out.split("\n").at(-2) ?? "")?.[1];
		let clock = Date.UTC(2026, 11, 4, 4, 0, 0);
		const again = context(instance, {}, { now: () => (clock += 1000) });
		expect(await asterra(again, ["restore", "--repo", repo, "--user", "ada@example.com", "--yes"])).toBe(0);
		expect(used(again.output())).toBe(used(ctx.output()));
		expect(readdirSync(join(repo, "snapshots"))).toHaveLength(3);
	});

	it("accepts a lost answer of the complete call only when the instance has the same bytes", async () => {
		const { instance, repo } = await backedUp();
		const key = `drive/${ADA}/itm_1/ver_1`;
		const original = instance.blobs.get(key)?.bytes as Buffer;
		const args = ["restore", "--repo", repo, "--user", "ada@example.com", "--yes", "--no-safety-backup"];
		// The complete call went through, and the answer got lost: the blob has the bytes of the backup.
		instance.blobs.delete(key);
		instance.lostComplete.set(key, original);
		expect(await asterra(context(instance), args)).toBe(0);
		expect(instance.restores.map((restore) => restore.kind)).toEqual(["mailbox", "drive", "document", "calendar"]);
		// A different write left other bytes of the same size under the key: the restore stops before the drive rows.
		instance.blobs.delete(key);
		instance.lostComplete.set(key, Buffer.alloc(original.length, 1));
		const ctx = context(instance);
		expect(await asterra(ctx, args)).toBe(1);
		expect(instance.restores.slice(4).map((restore) => [restore.kind, restore.committed])).toEqual([
			["mailbox", true],
			["drive", false],
		]);
	});

	it("stops a restore whose lock a different run took over, before the next write to the instance", async () => {
		const { instance, repo } = await backedUp();
		const other = `${JSON.stringify({ pid: 1, host: "other-host", at: "2026-12-04T09:00:00Z", id: "other" })}\n`;
		const fetch = async (input: string | URL | Request, init?: RequestInit) => {
			const response = await instance.fetch(input, init);
			// This run is paused for hours after the commit of the mailbox, and a different run takes over its lock.
			if (String(input).endsWith("/commit")) writeFileSync(join(repo, "lock"), other);
			return response;
		};
		const ctx = context({ ...instance, fetch } as never);
		const args = ["restore", "--repo", repo, "--user", "ada@example.com", "--yes", "--no-safety-backup"];
		expect(await asterra(ctx, args)).toBe(1);
		expect(ctx.errors()).toMatch(/A different run took over the lock/);
		expect(instance.restores.map((restore) => [restore.kind, restore.committed])).toEqual([["mailbox", true]]);
		expect(readFileSync(join(repo, "lock"), "utf8")).toBe(other);
	});

	it("skips a doc that the restored drive does not hold, and restores the rest", async () => {
		const { instance, repo } = await backedUp();
		instance.vanished.add("restore:document:itm_doc");
		const ctx = context(instance);
		expect(
			await asterra(ctx, ["restore", "--repo", repo, "--user", "ada@example.com", "--yes", "--no-safety-backup"]),
		).toBe(0);
		expect(ctx.output()).toMatch(/Skipped the doc or sheet itm_doc/);
		expect(instance.restores.map((restore) => restore.kind)).toEqual(["mailbox", "drive", "calendar"]);
	});

	it("asks on a terminal, needs --yes without one, and refuses an unknown address", async () => {
		const { instance, repo } = await backedUp();
		const noTerminal = context(instance);
		expect(await asterra(noTerminal, ["restore", "--repo", repo, "--user", "ada@example.com"])).toBe(1);
		expect(noTerminal.errors()).toMatch(/give --yes/);
		const declined = context(instance, {}, { prompt: scripted([false]) });
		expect(await asterra(declined, ["restore", "--repo", repo, "--user", "ada@example.com"])).toBe(1);
		expect(declined.errors()).toMatch(/Nothing changed/);
		expect(instance.restores).toHaveLength(0);
		const unknown = context(instance);
		expect(await asterra(unknown, ["restore", "--repo", repo, "--user", "nobody@example.com", "--yes"])).toBe(1);
		expect(unknown.errors()).toMatch(/no person or agent with the address/);
		const noUser = context(instance);
		expect(await asterra(noUser, ["restore", "--repo", repo])).toBe(1);
		expect(noUser.errors()).toMatch(/--user/);
	});

	it("skips the safety snapshot with --no-safety-backup", async () => {
		const { instance, repo } = await backedUp();
		const ctx = context(instance);
		expect(
			await asterra(ctx, ["restore", "--repo", repo, "--user", "ada@example.com", "--yes", "--no-safety-backup"]),
		).toBe(0);
		expect(readdirSync(join(repo, "snapshots"))).toHaveLength(1);
		expect(instance.restores).toHaveLength(4);
	});

	it("restores only the data that --only names, and refuses an unknown name", async () => {
		const { instance, repo } = await backedUp();
		instance.blobs.delete(`drive/${ADA}/itm_1/ver_1`);
		const base = ["restore", "--repo", repo, "--user", "ada@example.com", "--yes", "--no-safety-backup"];
		const mail = context(instance);
		expect(await asterra(mail, [...base, "--only", "mail"])).toBe(0);
		expect(instance.restores.map((restore) => restore.kind)).toEqual(["mailbox"]);
		// The drive is not restored, so its missing blob does not go up.
		expect(instance.uploads).toHaveLength(0);
		const drive = context(instance);
		expect(await asterra(drive, [...base, "--only", "drive, calendar"])).toBe(0);
		expect(instance.restores.map((restore) => restore.kind)).toEqual(["mailbox", "drive", "document", "calendar"]);
		expect(instance.uploads).toHaveLength(2);
		const wrong = context(instance);
		expect(await asterra(wrong, [...base, "--only", "mail,chat"])).toBe(1);
		expect(wrong.errors()).toMatch(/"chat" is not one/);
		expect(instance.restores).toHaveLength(4);
	});

	it("refuses a damaged blob file and a manifest that names a file outside the repository, and changes nothing", async () => {
		const { instance, repo } = await backedUp();
		instance.blobs.delete(`mail/raw/${ADA}/m1`);
		const [snapshot] = readdirSync(join(repo, "snapshots"));
		const manifestPath = join(repo, "snapshots", snapshot as string, "manifest.json");
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		const indexText = gunzipSync(readFileSync(join(repo, manifest.blob_index.file))).toString("utf8");
		const index = JSON.parse(indexText.split("\n")[0] ?? "{}") as { file: string };
		const blobFile = join(repo, index.file);
		const original = readFileSync(blobFile);
		const flipped = Buffer.from(original);
		flipped.writeUInt8(flipped.readUInt8(0) ^ 1, 0);
		writeFileSync(blobFile, flipped);
		const args = ["restore", "--repo", repo, "--user", "ada@example.com", "--yes", "--no-safety-backup"];
		const damaged = context(instance);
		expect(await asterra(damaged, args)).toBe(1);
		expect(damaged.errors()).toMatch(/SHA-256 does not match/);
		writeFileSync(blobFile, original);

		writeFileSync(
			manifestPath,
			JSON.stringify({ ...manifest, blob_index: { ...manifest.blob_index, file: "../../outside" } }),
		);
		const tampered = context(instance);
		expect(await asterra(tampered, args)).toBe(1);
		expect(tampered.errors()).toMatch(/names a file outside the repository/);

		// A symbolic link in the repository to a file outside it is refused, also when the bytes match the hash.
		writeFileSync(manifestPath, JSON.stringify(manifest));
		const outside = join(repo, "..", "outside-blob");
		writeFileSync(outside, original);
		rmSync(blobFile);
		symlinkSync(outside, blobFile);
		const linked = context(instance);
		expect(await asterra(linked, args)).toBe(1);
		expect(linked.errors()).toMatch(/names a file outside the repository/);
		expect(instance.uploads).toHaveLength(0);
		expect(instance.restores).toHaveLength(0);
	});

	it("splits large rows into batches under the size limit, and keeps each other record", async () => {
		const big = "x".repeat(300 * 1024);
		const records = [
			{ t: "header" },
			{ t: "ddl", items: [] },
			{ t: "rows", table: "t", columns: ["a"], rows: Array.from({ length: 12 }, () => [big]) },
			{ t: "sequence", rows: [] },
			{ t: "end", tables: {} },
		];
		const out: BackupRecord[][] = [];
		for await (const batch of batches(records as BackupRecord[])) out.push(batch);
		expect(out.length).toBeGreaterThan(1);
		for (const batch of out) expect(JSON.stringify(batch).length).toBeLessThan(2.2 * 1024 * 1024);
		const flat = out.flat();
		expect(flat.filter((record) => record.t === "rows").flatMap((record) => record.rows as unknown[])).toHaveLength(12);
		expect(flat.map((record) => record.t).filter((t) => t !== "rows")).toEqual(["sequence", "end"]);
	});
});

describe("the backup arguments", () => {
	it("refuses a --keep that is not a whole number, and an unknown backup command", async () => {
		const ctx = context(fakeInstance());
		expect(await asterra(ctx, ["backup", "--keep", "zero"])).toBe(2);
		const unknown = context(fakeInstance());
		expect(await asterra(unknown, ["backup", "export", "--repo", newRepoDir()])).toBe(1);
		expect(unknown.errors()).toMatch(/Unknown backup command/);
	});
});

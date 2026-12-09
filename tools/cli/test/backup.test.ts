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
import { ADA, fakeInstance, TOKEN } from "./fake-instance.ts";
import { type FakeContext, fakeContext, scripted } from "./fakes.ts";

// The backup commands against a fake instance behind ctx.fetch, with a real repository in a temporary folder.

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
		// A retried first page sends the same idempotency key, so the directory makes no second snapshot.
		const [first, second, third] = instance.calls.filter((call) => call.path === "/api/v1/backups/objects/export");
		expect(first?.input.idempotency_key).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
		expect([second?.input.idempotency_key, third?.input.idempotency_key]).toEqual([
			first?.input.idempotency_key,
			first?.input.idempotency_key,
		]);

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
		// The directory export has two pages and a change stamp, as each object: it changes once, then stays.
		instance.changing.set("directory:directory", 1);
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
		expect(consistency).toMatchObject({ mailbox: true, calendar: false, directory: true });
		const exports = instance.calls.filter((call) => call.path === "/api/v1/backups/objects/export");
		expect(exports.filter((call) => call.input.kind === "mailbox" && call.input.cursor === undefined)).toHaveLength(3);
		const directoryStarts = exports.filter(
			(call) => call.input.kind === "directory" && call.input.cursor === undefined,
		);
		expect(directoryStarts).toHaveLength(2);
		// Each new try is a new export, with a new key. A later page sends no key.
		expect(new Set(directoryStarts.map((call) => call.input.idempotency_key)).size).toBe(2);
		expect(
			exports.filter((call) => call.input.cursor !== undefined && call.input.idempotency_key !== undefined),
		).toEqual([]);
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

describe("asterra undelete", () => {
	it("brings back a deleted person with the addresses of the newest snapshot that has them, and restore waits for it", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		expect(await asterra(context(instance), ["backup", "--repo", repo])).toBe(0);
		const [before] = readdirSync(join(repo, "snapshots"));
		// The person is deleted, and a later backup has them without an address.
		instance.deleted.add(ADA);
		let clock = Date.UTC(2026, 11, 5, 3, 15, 0);
		const later = context(instance, {}, { now: () => (clock += 1000) });
		expect(await asterra(later, ["backup", "--repo", repo])).toBe(0);
		expect(readdirSync(join(repo, "snapshots"))).toHaveLength(2);

		// A restore of a deleted person stops before any change, with the way forward.
		const restoring = context(instance);
		expect(
			await asterra(restoring, [
				"restore",
				"--repo",
				repo,
				"--user",
				"ada@example.com",
				"--snapshot",
				before as string,
				"--yes",
			]),
		).toBe(1);
		expect(restoring.errors()).toMatch(/is deleted on the instance\. Bring them back first: asterra undelete/);
		expect(instance.restores).toEqual([]);
		expect(readdirSync(join(repo, "snapshots"))).toHaveLength(2);

		// An undelete changes the directory: without a terminal, it needs --yes.
		const args = ["undelete", "--repo", repo, "--user", "Ada@Example.com"];
		const noTerminal = context(instance);
		expect(await asterra(noTerminal, args)).toBe(1);
		expect(noTerminal.errors()).toMatch(/give --yes/);
		expect(instance.undeletes).toEqual([]);

		const ctx = context(instance);
		expect(await asterra(ctx, [...args, "--yes"])).toBe(0);
		expect(instance.undeletes).toEqual([
			{ principal_id: ADA, primary_address: "ada@example.com", aliases: ["a.lovelace@example.com"] },
		]);
		expect(ctx.output()).toContain(`addresses of the snapshot ${before}`);
		expect(ctx.output()).toMatch(/They are archived/);
		expect(ctx.output()).toMatch(/invite link/);
		// A second run finds the person live, and changes nothing.
		const again = context(instance);
		expect(await asterra(again, [...args, "--yes"])).toBe(0);
		expect(again.output()).toMatch(/is not deleted\. Nothing changed\./);
		expect(instance.undeletes).toHaveLength(1);
		// The restore can now roll the data back to the snapshot.
		const rollback = ["restore", "--repo", repo, "--user", "ada@example.com", "--snapshot", before as string];
		expect(await asterra(context(instance), [...rollback, "--yes", "--no-safety-backup"])).toBe(0);
		expect(instance.restores.map((restore) => restore.kind)).toEqual(["mailbox", "drive", "document", "calendar"]);
	});

	it("finds the deleted person when a new account has the address, and stops until the address is free", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		expect(await asterra(context(instance), ["backup", "--repo", repo])).toBe(0);
		const [before] = readdirSync(join(repo, "snapshots"));
		// Ada is deleted, a new account gets her address, and a later backup has the new account with it.
		instance.deleted.add(ADA);
		const fresh = { id: "prn_new", kind: "human", name: "Ada Two", addresses: ["ada@example.com"], deleted: false };
		instance.extraOwners.set(fresh.id, fresh);
		let clock = Date.UTC(2026, 11, 5, 3, 15, 0);
		expect(await asterra(context(instance, {}, { now: () => (clock += 1000) }), ["backup", "--repo", repo])).toBe(0);
		const [, after] = readdirSync(join(repo, "snapshots")).sort();

		// With the later snapshot only, the live new account has the address, and nothing changes.
		const pinned = context(instance);
		const args = ["undelete", "--repo", repo, "--user", "ada@example.com", "--yes"];
		expect(await asterra(pinned, [...args, "--snapshot", after as string])).toBe(0);
		expect(pinned.output()).toMatch(/Ada Two \(prn_new\) has ada@example\.com, and is not deleted\. Nothing changed\./);
		expect(pinned.output()).toMatch(/give no --snapshot/);

		// Without --snapshot, the older snapshot has Ada. The new account still has the address, so the CLI stops
		// before any call, and names the account.
		const taken = context(instance);
		expect(await asterra(taken, args)).toBe(1);
		expect(taken.errors()).toMatch(
			/Ada Two \(prn_new\) has ada@example\.com now, and is not deleted\. Free the address first/,
		);
		expect(instance.undeletes).toEqual([]);

		// When the address is free, Ada comes back with the addresses of the older snapshot.
		fresh.addresses = ["ada.two@example.com"];
		const ctx = context(instance);
		expect(await asterra(ctx, args)).toBe(0);
		expect(ctx.output()).toContain(`addresses of the snapshot ${before}`);
		expect(instance.undeletes).toEqual([
			{ principal_id: ADA, primary_address: "ada@example.com", aliases: ["a.lovelace@example.com"] },
		]);
	});

	it("takes the addresses from the newest snapshot that has the person with addresses", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		// Bea had bea.old@ first. Before the next backup, her addresses changed to bea@.
		const bea = { id: "prn_bea", kind: "human", name: "Bea", addresses: ["bea.old@example.com"], deleted: false };
		instance.extraOwners.set(bea.id, bea);
		let clock = Date.UTC(2026, 11, 5, 3, 15, 0);
		const later = () => context(instance, {}, { now: () => (clock += 1000) });
		expect(await asterra(later(), ["backup", "--repo", repo])).toBe(0);
		bea.addresses = ["bea@example.com"];
		expect(await asterra(later(), ["backup", "--repo", repo])).toBe(0);
		const [, newest] = readdirSync(join(repo, "snapshots")).sort();
		// Then she is deleted. The undelete with her old address brings back the addresses at the delete.
		bea.deleted = true;
		bea.addresses = [];
		const ctx = context(instance);
		expect(await asterra(ctx, ["undelete", "--repo", repo, "--user", "bea.old@example.com", "--yes"])).toBe(0);
		expect(ctx.output()).toContain(`addresses of the snapshot ${newest}`);
		expect(instance.undeletes).toEqual([{ principal_id: bea.id, primary_address: "bea@example.com", aliases: [] }]);
	});

	it("gives a new primary address in place of an address that a new account has", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		expect(await asterra(context(instance), ["backup", "--repo", repo])).toBe(0);
		// Ada is deleted, and the organization keeps her primary address with a new account.
		instance.deleted.add(ADA);
		const fresh = { id: "prn_new", kind: "human", name: "Ada Two", addresses: ["ada@example.com"], deleted: false };
		instance.extraOwners.set(fresh.id, fresh);
		const ctx = context(instance);
		const args = ["undelete", "--repo", repo, "--user", "ada@example.com", "--address", "ada.l@example.com"];
		expect(await asterra(ctx, [...args, "--yes"])).toBe(0);
		expect(ctx.output()).toMatch(
			/with these addresses:\n {2}ada\.l@example\.com \(primary\), a\.lovelace@example\.com/,
		);
		expect(ctx.output()).toMatch(/These addresses of the snapshot do not come back: ada@example\.com/);
		expect(instance.undeletes).toEqual([
			{ principal_id: ADA, primary_address: "ada.l@example.com", aliases: ["a.lovelace@example.com"] },
		]);
		// The roll back uses an address that the snapshot has.
		expect(ctx.output()).toMatch(/asterra restore --user ada@example\.com --snapshot/);
	});

	it('sends no aliases with --aliases "", and an alias of the snapshot can become the primary', async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		expect(await asterra(context(instance), ["backup", "--repo", repo])).toBe(0);
		instance.deleted.add(ADA);
		const args = ["undelete", "--repo", repo, "--user", "ada@example.com", "--yes"];
		expect(await asterra(context(instance), [...args, "--aliases", ""])).toBe(0);
		expect(instance.undeletes).toEqual([{ principal_id: ADA, primary_address: "ada@example.com", aliases: [] }]);

		// The alias becomes the primary, and it is not also sent as an alias.
		instance.deleted.add(ADA);
		const promoted = context(instance);
		expect(await asterra(promoted, [...args, "--address", "a.lovelace@example.com"])).toBe(0);
		expect(instance.undeletes[1]).toEqual({
			principal_id: ADA,
			primary_address: "a.lovelace@example.com",
			aliases: [],
		});
		expect(promoted.output()).toMatch(/do not come back: ada@example\.com/);
	});

	it("shows the refusal of the instance for an address on a domain that is not saved, and changes nothing", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		expect(await asterra(context(instance), ["backup", "--repo", repo])).toBe(0);
		instance.deleted.add(ADA);
		const ctx = context(instance);
		const args = ["undelete", "--repo", repo, "--user", "ada@example.com", "--address", "ada@other.test", "--yes"];
		expect(await asterra(ctx, args)).toBe(1);
		expect(ctx.errors()).toMatch(/ada@other\.test does not use a saved mail domain/);
		expect(instance.undeletes).toEqual([]);
		expect(instance.deleted.has(ADA)).toBe(true);
	});

	it("stops before the confirm for an empty --address, a repeated address, and an address that a live person has", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		expect(await asterra(context(instance), ["backup", "--repo", repo])).toBe(0);
		instance.deleted.add(ADA);
		// Bob is live, and never had an address of Ada.
		instance.extraOwners.set("prn_bob2", {
			id: "prn_bob2",
			kind: "human",
			name: "Bob",
			addresses: ["bob@example.com"],
			deleted: false,
		});
		const base = ["undelete", "--repo", repo, "--user", "ada@example.com"];
		const refused = async (extra: string[], message: RegExp) => {
			const ctx = context(instance);
			expect(await asterra(ctx, [...base, ...extra])).toBe(1);
			expect(ctx.errors()).toMatch(message);
			// No terminal and no --yes: a refusal after the plan would say "give --yes" instead.
			expect(ctx.errors()).not.toMatch(/give --yes/);
		};
		// An empty --address is a usage mistake, not the primary of the snapshot.
		await refused(["--address", " "], /--address needs an address/);
		await refused(
			["--address", "ada.l@example.com", "--aliases", "b@example.com,ADA.L@example.com"],
			/Each address must be different/,
		);
		await refused(
			["--address", "bob@example.com"],
			/Bob \(prn_bob2\) has bob@example\.com now, and is not deleted\..*--address and --aliases/,
		);
		await refused(["--aliases", "bob@example.com"], /Bob \(prn_bob2\) has bob@example\.com now/);
		expect(instance.undeletes).toEqual([]);
	});

	it("stops before the confirm for a person whose data was erased, and a restore of them points to a rebuild", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		const eve = { id: "prn_eve", kind: "human", name: "Eve", addresses: ["eve@example.com"], deleted: false };
		instance.extraOwners.set(eve.id, eve);
		expect(await asterra(context(instance), ["backup", "--repo", repo])).toBe(0);
		instance.extraOwners.set(eve.id, { ...eve, addresses: [], deleted: true, erased: true });
		const ctx = context(instance);
		expect(await asterra(ctx, ["undelete", "--repo", repo, "--user", "eve@example.com", "--yes"])).toBe(1);
		expect(ctx.errors()).toMatch(/The data of Eve \(prn_eve\) was erased\. An undelete cannot bring it back/);
		expect(ctx.output()).not.toMatch(/were not erased/);
		expect(instance.undeletes).toEqual([]);

		// A restore of Eve does not send the operator to an undelete that the instance refuses.
		const restoring = context(instance);
		expect(await asterra(restoring, ["restore", "--repo", repo, "--user", "eve@example.com", "--yes"])).toBe(1);
		expect(restoring.errors()).toMatch(/The data of Eve \(prn_eve\) was erased\. .*\(restore --instance\)/);
		expect(restoring.errors()).not.toMatch(/Bring them back first/);
		expect(instance.restores).toEqual([]);
	});

	it("refuses --address and --aliases for a different command", async () => {
		const instance = fakeInstance();
		const ctx = context(instance);
		expect(await asterra(ctx, ["restore", "--user", "ada@example.com", "--address", "x@example.com"])).toBe(2);
		expect(ctx.errors()).toMatch(/--address and --aliases are for undelete only/);
		const smoke = context(instance);
		expect(await asterra(smoke, ["smoke", "https://work.example.com", "--aliases", ""])).toBe(2);
		expect(smoke.errors()).toMatch(/--address and --aliases are for undelete only/);
	});

	it("refuses the flags of a restore", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		expect(await asterra(context(instance), ["backup", "--repo", repo])).toBe(0);
		const ctx = context(instance);
		expect(await asterra(ctx, ["undelete", "--repo", repo, "--user", "ada@example.com", "--only", "mail"])).toBe(1);
		expect(ctx.errors()).toMatch(/are for restore, not for undelete/);
	});

	it("refuses an address that no instance snapshot has", async () => {
		const instance = fakeInstance();
		const repo = newRepoDir();
		expect(await asterra(context(instance), ["backup", "--repo", repo])).toBe(0);
		const ctx = context(instance);
		expect(await asterra(ctx, ["undelete", "--repo", repo, "--user", "nobody@example.com", "--yes"])).toBe(1);
		expect(ctx.errors()).toMatch(/No instance snapshot of the repository has a person or agent with the address/);
		expect(instance.undeletes).toEqual([]);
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

describe("asterra restore of a team mailbox, a shared drive and a room", () => {
	async function backedUp() {
		const instance = fakeInstance({ shared: true });
		const repo = newRepoDir();
		expect(await asterra(context(instance), ["backup", "--repo", repo])).toBe(0);
		return { instance, repo };
	}

	it("finds a shared drive by its name, backs it up first, and restores it with its docs and their blobs", async () => {
		const { instance, repo } = await backedUp();
		instance.blobs.delete("drive/drv_fin/itm_2/ver_1");
		instance.blobs.delete("document/itm_fdoc/v1");
		const ctx = context(instance);
		// The name has a different case, and a deleted shared drive of the snapshot has the same name.
		expect(await asterra(ctx, ["restore", "--repo", repo, "--shared-drive", "finance", "--yes"])).toBe(0);
		expect(ctx.output()).toMatch(/Restore the shared drive Finance \(drv_fin\)/);
		expect(ctx.output()).toMatch(/got access after the snapshot loses it/);
		expect(instance.restores.map((restore) => [restore.kind, restore.id, restore.committed])).toEqual([
			["drive", "drv_fin", true],
			["document", "itm_fdoc", true],
		]);
		expect(instance.restores[1]?.driveId).toBe("drv_fin");
		// The blob of a doc goes up with the shared drive that holds the doc.
		expect(instance.uploads.map((upload) => [upload.key, upload.driveId])).toEqual([
			["drive/drv_fin/itm_2/ver_1", undefined],
			["document/itm_fdoc/v1", "drv_fin"],
		]);

		// The safety snapshot has only the shared drive and its doc, and its scope names the shared drive.
		const safetyId = /Wrote the safety snapshot (\S+)\./.exec(ctx.output())?.[1] as string;
		// A safety snapshot has no directory, so the undo command names the shared drive by its id.
		expect(ctx.output()).toContain(
			`To undo this restore, run: asterra restore --shared-drive drv_fin --snapshot ${safetyId}`,
		);
		const safety = JSON.parse(readFileSync(join(repo, "snapshots", safetyId, "manifest.json"), "utf8"));
		expect(safety.scope).toEqual({ type: "object", kind: "drive", id: "drv_fin" });
		expect(safety.objects.map((object: { kind: string; id: string }) => `${object.kind}:${object.id}`)).toEqual([
			"drive:drv_fin",
			"document:itm_fdoc",
		]);
		const list = context(instance);
		expect(await asterra(list, ["backup", "list", "--repo", repo])).toBe(0);
		expect(list.output()).toMatch(new RegExp(`${safetyId}\\s+safety`));

		// The safety snapshot has no directory: it finds the shared drive by its id, and undoes the restore.
		const undo = context(instance);
		const args = ["restore", "--repo", repo, "--snapshot", safetyId, "--yes", "--no-safety-backup"];
		expect(await asterra(undo, [...args, "--shared-drive", "drv_fin"])).toBe(0);
		expect(instance.restores.slice(2).map((restore) => [restore.kind, restore.id])).toEqual([
			["drive", "drv_fin"],
			["document", "itm_fdoc"],
		]);
		const byName = context(instance);
		expect(await asterra(byName, [...args, "--shared-drive", "Finance"])).toBe(1);
		expect(byName.errors()).toMatch(/It has no directory, so give the id of the shared drive/);
	});

	it("finds a team mailbox by its address and a room by its name, and refuses a name of two rooms", async () => {
		const { instance, repo } = await backedUp();
		const mailbox = context(instance);
		const args = ["restore", "--repo", repo, "--yes", "--no-safety-backup"];
		expect(await asterra(mailbox, [...args, "--team-mailbox", "Ops@Example.com"])).toBe(0);
		expect(mailbox.output()).toMatch(/Its members stay as they are now/);
		// The room deletes its file after the first check of the CLI. The CLI checks again after the start of the restore.
		instance.deleteAtBegin.add("chat/rm_gen/f1");
		const room = context(instance);
		expect(await asterra(room, [...args, "--room", "general"])).toBe(0);
		expect(room.output()).toMatch(/A call in the room ends now/);
		// The missing file of the room goes up, with no drive.
		expect(instance.uploads.map((upload) => [upload.key, upload.driveId])).toEqual([["chat/rm_gen/f1", undefined]]);
		expect(instance.restores.map((restore) => [restore.kind, restore.id, restore.committed])).toEqual([
			["mailbox", "tmb_ops", true],
			["chat_room", "rm_gen", true],
		]);
		const twoRooms = context(instance);
		expect(await asterra(twoRooms, [...args, "--room", "Random"])).toBe(1);
		expect(twoRooms.errors()).toMatch(/more than one room Random: rm_r1, rm_r2\. Give --room <id>/);
		// The id of a principal mailbox is not a team mailbox.
		const principal = context(instance);
		expect(await asterra(principal, [...args, "--team-mailbox", ADA])).toBe(1);
		expect(principal.errors()).toMatch(/The snapshot \S+ has no team mailbox prn_ada\./);
		expect(instance.restores).toHaveLength(2);
	});

	it("stops before any change for a deleted room or shared drive, and refuses flags that do not go together", async () => {
		const { instance, repo } = await backedUp();
		instance.deletedShared.add("rm_gen");
		instance.deletedShared.add("drv_fin");
		const ctx = context(instance);
		expect(await asterra(ctx, ["restore", "--repo", repo, "--room", "General", "--yes"])).toBe(1);
		expect(ctx.errors()).toMatch(/The instance has no room General \(rm_gen\): it was deleted\. .*restore --instance/);
		const drive = context(instance);
		expect(await asterra(drive, ["restore", "--repo", repo, "--shared-drive", "Finance", "--yes"])).toBe(1);
		expect(drive.errors()).toMatch(/The instance has no shared drive Finance \(drv_fin\): it was deleted/);
		// An instance of an older release lists each object: the CLI stops before the safety snapshot.
		instance.release.ignoresObjectId = true;
		const old = context(instance);
		expect(await asterra(old, ["restore", "--repo", repo, "--team-mailbox", "ops@example.com", "--yes"])).toBe(1);
		expect(old.errors()).toMatch(/older than this CLI/);
		instance.release.ignoresObjectId = false;
		expect(instance.restores).toHaveLength(0);
		expect(readdirSync(join(repo, "snapshots"))).toHaveLength(1);

		const refused = async (argv: string[], code: number, message: RegExp) => {
			const run = context(instance);
			expect(await asterra(run, argv)).toBe(code);
			expect(run.errors()).toMatch(message);
		};
		const base = ["restore", "--repo", repo, "--yes"];
		await refused([...base, "--room", "General", "--user", "ada@example.com"], 1, /give only one of/);
		await refused([...base, "--room", "General", "--shared-drive", "Finance"], 1, /give only one of/);
		await refused([...base, "--room", "General", "--only", "mail"], 1, /--only goes only with --user/);
		await refused([...base, "--room", "Nowhere"], 1, /has no room Nowhere/);
		await refused(
			[...base, "--instance", "--shared-drive", "Finance"],
			1,
			/--instance does not go with --shared-drive/,
		);
		await refused(["backup", "--repo", repo, "--room", "General"], 2, /are for restore only/);
		expect(instance.restores).toHaveLength(0);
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

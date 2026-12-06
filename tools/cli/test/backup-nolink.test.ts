import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Repo, sha256 } from "../src/backup/repo.ts";

// A backup repository on a file system without hard links, for example exFAT or some network mounts: `link` fails
// with EPERM there, and the CLI puts each file at its name with a check and a rename.

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		link: vi.fn(async () => {
			throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
		}),
	};
});

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("a backup repository on a file system without hard links", () => {
	it("makes the repository, keeps a blob file that exists, and refuses a second manifest", async () => {
		const dir = join(mkdtempSync(join(tmpdir(), "asterra-nolink-")), "repo");
		dirs.push(dir);
		const now = Date.UTC(2026, 11, 6);
		const made = await Repo.open(dir, null, { create: true, now });
		expect(made.created).toBe(true);
		expect(link).toHaveBeenCalled();
		const again = await Repo.open(dir, null, { create: true, now });
		expect(again.created).toBe(false);
		expect(again.repo.config.repo_id).toBe(made.repo.config.repo_id);

		const repo = made.repo;
		const first = await repo.createWriter("blobs/aa/blob", false);
		await first.write(Buffer.from("first bytes"));
		expect(await first.finish()).toEqual({ bytes: 11, sha256: sha256("first bytes") });
		// A second copy of the blob keeps the file that is there, and gives its size and its SHA-256.
		const second = await repo.createWriter("blobs/aa/blob", false);
		await second.write(Buffer.from("other"));
		expect(await second.finish()).toEqual({ bytes: 11, sha256: sha256("first bytes") });
		expect(readFileSync(join(dir, "blobs/aa/blob"), "utf8")).toBe("first bytes");

		await repo.writeAtomic("snapshots/s1/manifest.json", Buffer.from("{}"));
		await expect(repo.writeAtomic("snapshots/s1/manifest.json", Buffer.from("[]"))).rejects.toThrow(/exists already/);
		expect(readFileSync(join(dir, "snapshots/s1/manifest.json"), "utf8")).toBe("{}");
		const files = readdirSync(dir, { recursive: true }) as string[];
		expect(files.filter((file) => file.includes(".tmp-"))).toEqual([]);
	});
});

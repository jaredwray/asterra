// A backup repository: a folder that holds snapshots. Each blob is stored once and shared by the snapshots, so a
// second backup copies only the blobs that are new.
//
//   <repo>/asterra-backup.json                          format, id and encryption (plain JSON, no secret)
//   <repo>/lock                                         while a command writes
//   <repo>/snapshots/<id>/manifest.json[.enc]           written last: a snapshot without it is not complete
//   <repo>/snapshots/<id>/objects/<kind>/<id>.ndjson.gz[.enc]
//   <repo>/snapshots/<id>/blobs.ndjson.gz[.enc]         one line for each blob: key, size, etag, file, sha256
//   <repo>/blobs/<aa>/<sha256 of key and etag>[.enc]
//
// With encryption, each file but asterra-backup.json is sealed (crypto.ts), and the names hold only ids and hashes.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { link, mkdir, open, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { Refusal } from "../errors.ts";
import type { Kind } from "./api.ts";
import { decrypt, type EncryptionInfo, encrypt, newEncryption, openEncryption } from "./crypto.ts";

export const REPO_FORMAT = 1;
const CONFIG = "asterra-backup.json";

export interface RepoConfig {
	format: number;
	repo_id: string;
	created_at: string;
	encryption: EncryptionInfo | null;
}

export interface ManifestObject {
	kind: Kind;
	id: string;
	owner_id: string | null;
	parent: string | null;
	file: string;
	bytes: number;
	sha256: string;
	schema_version: number;
	rows: number;
	blob_prefixes: string[];
}

export interface Manifest {
	format: number;
	snapshot_id: string;
	started_at: string;
	finished_at: string;
	cli_version: string;
	scope: { type: "instance" } | { type: "user"; principal_id: string };
	reason?: "pre-restore";
	instance: { origin: string; d1_migrations: string[]; encryption_key_id: string | null };
	owners: { id: string; kind: string; name: string; addresses: string[]; deleted: boolean }[];
	objects: ManifestObject[];
	blob_index: { file: string; sha256: string; count: number; bytes: number };
	excluded: { name: string; reason: string }[];
	/** The objects and blobs that somebody deleted between the list and the copy. */
	gone?: { kind: string; id: string }[];
}

export interface BlobEntry {
	key: string;
	size: number;
	etag: string;
	file: string;
	sha256: string;
}

export function sha256(bytes: Buffer | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export class Repo {
	readonly dir: string;
	readonly config: RepoConfig;
	readonly #key: Buffer | null;

	private constructor(dir: string, config: RepoConfig, key: Buffer | null) {
		this.dir = dir;
		this.config = config;
		this.#key = key;
	}

	get encrypted(): boolean {
		return this.#key !== null;
	}

	/** The suffix of a stored file: `.enc` in an encrypted repository. */
	get suffix(): string {
		return this.encrypted ? ".enc" : "";
	}

	/**
	 * Opens a repository, or makes it when `create` is true and the folder has none. A new repository with a
	 * passphrase is encrypted. An encrypted repository needs its passphrase, and a plain one refuses a passphrase,
	 * so a run cannot mix the two. `exposed` is true for a plain repository that other users of the computer can read.
	 */
	static async open(
		dir: string,
		passphrase: string | null,
		options: { create: boolean; now: number },
	): Promise<{ repo: Repo; created: boolean; exposed: boolean }> {
		const path = join(dir, CONFIG);
		if (!existsSync(path)) {
			if (!options.create) throw new Refusal(`${dir} is not a backup repository: it has no ${CONFIG}.`);
			if (existsSync(dir) && (await readdir(dir)).length > 0) {
				throw new Refusal(`${dir} is not empty and is not a backup repository. Give an empty or a new folder.`);
			}
			await mkdir(dir, { recursive: true, mode: 0o700 });
			const encryption = passphrase === null ? null : newEncryption(passphrase);
			const config: RepoConfig = {
				format: REPO_FORMAT,
				repo_id: randomUUID(),
				created_at: new Date(options.now).toISOString(),
				encryption: encryption?.info ?? null,
			};
			// The config goes in with a link, which fails when the file exists: of two first runs, one makes the
			// repository, and the other opens it.
			const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
			await writeFile(temporary, `${JSON.stringify(config, null, "\t")}\n`, { mode: 0o600, flag: "wx" });
			try {
				await link(temporary, path);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				return await Repo.open(dir, passphrase, { ...options, create: false });
			} finally {
				await unlink(temporary).catch(() => {});
			}
			return {
				repo: new Repo(dir, config, encryption?.key ?? null),
				created: true,
				exposed: await exposed(dir, config),
			};
		}
		const config = JSON.parse(await readFile(path, "utf8")) as RepoConfig;
		if (config.format !== REPO_FORMAT) {
			throw new Refusal(`${dir} has backup format ${config.format}. This CLI reads format ${REPO_FORMAT}.`);
		}
		if (config.encryption === null) {
			if (passphrase !== null) {
				throw new Refusal(
					`${dir} is not encrypted, but a passphrase was given. Unset ASTERRA_BACKUP_PASSPHRASE, or use a new repository.`,
				);
			}
			return { repo: new Repo(dir, config, null), created: false, exposed: await exposed(dir, config) };
		}
		if (passphrase === null) {
			throw new Refusal(
				`${dir} is encrypted. Give its passphrase in ASTERRA_BACKUP_PASSPHRASE or with --passphrase-file.`,
			);
		}
		return {
			repo: new Repo(dir, config, openEncryption(passphrase, config.encryption)),
			created: false,
			exposed: false,
		};
	}

	/**
	 * Takes the lock of the repository, so two runs of cron cannot write at the same time. A lock of a run on this
	 * computer that stopped (its process is not there) goes away. On SIGINT or SIGTERM, the run releases the lock
	 * before it stops.
	 */
	lock(now: number): () => void {
		const path = join(this.dir, "lock");
		let fd: number;
		try {
			fd = openSync(path, "wx", 0o600);
		} catch {
			if (!staleLock(path)) {
				throw new Refusal(
					`An other run holds the lock of ${this.dir}. If no run is active, delete ${path} and try again.`,
				);
			}
			rmSync(path, { force: true });
			try {
				fd = openSync(path, "wx", 0o600);
			} catch {
				throw new Refusal(`An other run holds the lock of ${this.dir}.`);
			}
		}
		writeSync(fd, `${JSON.stringify({ pid: process.pid, host: hostname(), at: new Date(now).toISOString() })}\n`);
		closeSync(fd);
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			process.off("SIGINT", onSignal);
			process.off("SIGTERM", onSignal);
			rmSync(path, { force: true });
		};
		const onSignal = (signal: NodeJS.Signals) => {
			release();
			process.exit(signal === "SIGINT" ? 130 : 143);
		};
		process.once("SIGINT", onSignal);
		process.once("SIGTERM", onSignal);
		return release;
	}

	/** Seals bytes for storage. `gzip` compresses them first (records, not blobs). */
	pack(plain: Buffer, gzip: boolean): Buffer {
		const bytes = gzip ? gzipSync(plain) : plain;
		return this.#key ? encrypt(this.#key, bytes) : bytes;
	}

	unpack(stored: Buffer, gzip: boolean, name: string): Buffer {
		const bytes = this.#key ? decrypt(this.#key, stored, name) : stored;
		if (!gzip) return bytes;
		try {
			return gunzipSync(bytes);
		} catch {
			throw new Refusal(`The backup file ${name} is damaged.`);
		}
	}

	/**
	 * The path of a file of the repository. A manifest names files, and a person who can change the repository can
	 * change the manifest, so a name that leaves the repository is refused.
	 */
	#path(relative: string): string {
		const parts = relative.split(/[\\/]/);
		const root = resolve(this.dir);
		const path = resolve(root, relative);
		if (
			relative.length === 0 ||
			isAbsolute(relative) ||
			parts.some((part) => part === "" || part === "." || part === "..") ||
			!path.startsWith(`${root}${sep}`)
		) {
			throw new Refusal(`The backup repository names a file outside the repository: ${relative.slice(0, 200)}.`);
		}
		return path;
	}

	/**
	 * Refuses a path that a symbolic link in the repository moves outside the repository. `#path` checks only the
	 * name, and a person who can write into a plain repository can add such a link.
	 */
	async #inside(path: string, relative: string): Promise<void> {
		const root = await realpath(this.dir);
		const real = await realpath(path);
		if (!real.startsWith(`${root}${sep}`)) {
			throw new Refusal(`The backup repository names a file outside the repository: ${relative.slice(0, 200)}.`);
		}
	}

	/** Writes a file through a temporary name, so a cut run never leaves a half file under the real name. */
	async writeAtomic(relative: string, bytes: Buffer): Promise<void> {
		const path = this.#path(relative);
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		await this.#inside(dirname(path), relative);
		// "wx" makes a new file and fails on a name that exists, also on a symbolic link, so the bytes stay here.
		const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
		await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
		await rename(temporary, path);
	}

	async read(relative: string): Promise<Buffer> {
		const path = this.#path(relative);
		if (!existsSync(path)) throw new Refusal(`The backup file ${relative} is missing.`);
		await this.#inside(path, relative);
		// O_NOFOLLOW refuses a link that somebody puts at the name after the check. Node has no call that opens a file
		// relative to a checked folder, so a changed folder can still point to a file with this name in a different
		// place. Only an encrypted repository proves the bytes of each file (AES-GCM).
		let handle: Awaited<ReturnType<typeof open>>;
		try {
			handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ELOOP") {
				throw new Refusal(`The backup repository names a file outside the repository: ${relative.slice(0, 200)}.`);
			}
			throw new Refusal(`The backup file ${relative} is missing.`);
		}
		try {
			return await handle.readFile();
		} finally {
			await handle.close();
		}
	}

	has(relative: string): boolean {
		return existsSync(this.#path(relative));
	}

	/** The repository path of a blob. Its name depends on the key and the etag, so a changed blob gets a new file. */
	blobPath(key: string, etag: string): string {
		const name = sha256(`${key}\n${etag}`);
		return `blobs/${name.slice(0, 2)}/${name}${this.suffix}`;
	}

	manifestPath(snapshotId: string): string {
		return `snapshots/${snapshotId}/manifest.json${this.suffix}`;
	}

	async writeJsonLines(relative: string, lines: readonly unknown[]): Promise<{ bytes: number; sha256: string }> {
		const text = lines.map((line) => JSON.stringify(line)).join("\n");
		const stored = this.pack(Buffer.from(text.length > 0 ? `${text}\n` : ""), true);
		await this.writeAtomic(relative, stored);
		return { bytes: stored.length, sha256: sha256(stored) };
	}

	async readJsonLines<T>(relative: string, expected?: string): Promise<T[]> {
		const stored = await this.read(relative);
		if (expected !== undefined && sha256(stored) !== expected) {
			throw new Refusal(`The backup file ${relative} changed after the backup: its SHA-256 does not match.`);
		}
		const text = this.unpack(stored, true, relative).toString("utf8");
		return text
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => JSON.parse(line) as T);
	}

	async writeManifest(manifest: Manifest): Promise<void> {
		await this.writeAtomic(
			this.manifestPath(manifest.snapshot_id),
			this.pack(Buffer.from(JSON.stringify(manifest)), false),
		);
	}

	async readManifest(snapshotId: string): Promise<Manifest> {
		const relative = this.manifestPath(snapshotId);
		const manifest = JSON.parse(this.unpack(await this.read(relative), false, relative).toString("utf8")) as Manifest;
		if (manifest.format !== REPO_FORMAT) {
			throw new Refusal(
				`The snapshot ${snapshotId} has format ${manifest.format}. This CLI reads format ${REPO_FORMAT}.`,
			);
		}
		if (manifest.snapshot_id !== snapshotId) {
			throw new Refusal(`The manifest in the folder ${snapshotId} is the manifest of ${manifest.snapshot_id}.`);
		}
		return manifest;
	}

	/** The ids of the complete snapshots, oldest first. */
	async snapshots(): Promise<string[]> {
		return (await this.snapshotDirs()).filter((id) => this.has(this.manifestPath(id)));
	}

	/** Each folder under snapshots/, complete or not, oldest first. */
	async snapshotDirs(): Promise<string[]> {
		const root = join(this.dir, "snapshots");
		if (!existsSync(root)) return [];
		await this.#inside(root, "snapshots");
		return (await readdir(root, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();
	}

	/**
	 * The snapshot with this id, or the newest complete snapshot. With `instanceOnly`, the default is the newest
	 * instance snapshot: a restore does not pick a safety snapshot or a user snapshot unless `--snapshot` names it.
	 */
	async pickSnapshot(snapshotId: string | undefined, options: { instanceOnly?: boolean } = {}): Promise<string> {
		const ids = await this.snapshots();
		if (snapshotId !== undefined) {
			if (!ids.includes(snapshotId)) throw new Refusal(`The repository has no complete snapshot ${snapshotId}.`);
			return snapshotId;
		}
		for (const id of [...ids].reverse()) {
			if (!options.instanceOnly || (await this.readManifest(id)).scope.type === "instance") return id;
		}
		throw new Refusal(`The repository ${this.dir} has no complete ${options.instanceOnly ? "instance " : ""}snapshot.`);
	}

	/** `rm` deletes a symbolic link, not its target, so only the folders above the snapshot need the check. */
	async removeSnapshot(snapshotId: string): Promise<void> {
		const path = this.#path(`snapshots/${snapshotId}`);
		await this.#inside(dirname(path), `snapshots/${snapshotId}`);
		await rm(path, { recursive: true, force: true });
	}

	/** Each blob file of the repository, as a repository path. */
	async blobFiles(): Promise<string[]> {
		const root = join(this.dir, "blobs");
		if (!existsSync(root)) return [];
		await this.#inside(root, "blobs");
		const files: string[] = [];
		// A symbolic link is not a directory here, so the walk does not leave the repository.
		for (const folder of await readdir(root, { withFileTypes: true })) {
			if (!folder.isDirectory()) continue;
			for (const name of await readdir(join(root, folder.name))) {
				if (!name.includes(".tmp-")) files.push(`blobs/${folder.name}/${name}`);
			}
		}
		return files;
	}

	async remove(relative: string): Promise<void> {
		const path = this.#path(relative);
		if (!existsSync(dirname(path))) return;
		await this.#inside(dirname(path), relative);
		await rm(path, { force: true });
	}

	async size(relative: string): Promise<number> {
		return (await stat(this.#path(relative))).size;
	}
}

/** True when the lock is from a run on this computer whose process is not there. */
function staleLock(path: string): boolean {
	let lock: { pid?: unknown; host?: unknown };
	try {
		lock = JSON.parse(readFileSync(path, "utf8")) as typeof lock;
	} catch {
		return false;
	}
	if (typeof lock.pid !== "number" || lock.host !== hostname()) return false;
	try {
		process.kill(lock.pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

/** The id of a snapshot from its time: `20261204T031500Z`. */
export function snapshotIdOf(now: number): string {
	return new Date(now)
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\.\d+Z$/, "Z");
}
/**
 * True when the repository is plain and the group or other users can open its folder (POSIX only). A copy from a NAS
 * or a different tool can have such modes. An encrypted repository holds no plain data, so its modes do not matter.
 */
async function exposed(dir: string, config: RepoConfig): Promise<boolean> {
	if (config.encryption !== null || process.platform === "win32") return false;
	return ((await stat(dir)).mode & 0o077) !== 0;
}

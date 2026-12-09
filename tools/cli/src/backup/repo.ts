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
import {
	closeSync,
	constants,
	existsSync,
	linkSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeSync,
} from "node:fs";
import { link, mkdir, open, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { createGunzip, gunzipSync, gzipSync } from "node:zlib";
import { Refusal } from "../errors.ts";
import type { Kind } from "./api.ts";
import { decrypt, type EncryptionInfo, encrypt, newEncryption, Opener, openEncryption, Sealer } from "./crypto.ts";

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
	/** False when the object kept changing during the backup, so the CLI read its pages with `allow_changes`. */
	consistent?: false;
}

export interface Manifest {
	format: number;
	snapshot_id: string;
	started_at: string;
	finished_at: string;
	cli_version: string;
	/** `object`: the safety snapshot of one team mailbox, shared drive or room (with the docs of a shared drive). */
	scope: { type: "instance" } | { type: "user"; principal_id: string } | { type: "object"; kind: string; id: string };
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

/** A file that the CLI writes in parts. It gets its real name only at `finish`, so a cut run leaves no half file. */
export interface FileWriter {
	/** Adds plain bytes. In a gzip file, each call is one gzip member: gunzip reads the members as one stream. */
	write(plain: Buffer): Promise<void>;
	/** Closes the file, gives it its name, and returns the size and the SHA-256 of the stored bytes. */
	finish(): Promise<{ bytes: number; sha256: string }>;
	/** Deletes the temporary file. Does nothing after `finish`. */
	abort(): Promise<void>;
}

/** The size of one read of a file. */
const READ_BYTES = 1024 * 1024;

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
			// The config never replaces a file: of two first runs, one makes the repository, and the other opens it.
			const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
			await writeFile(temporary, `${JSON.stringify(config, null, "\t")}\n`, { mode: 0o600, flag: "wx" });
			if (!(await placeFile(temporary, path))) return await Repo.open(dir, passphrase, { ...options, create: false });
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

	readonly #interrupted = new Set<() => void>();
	#lock: { path: string; text: string } | null = null;

	/** True when the lock file still has the text that this run wrote. */
	#holdsLock(): boolean {
		if (this.#lock === null) return false;
		try {
			return readFileSync(this.#lock.path, "utf8") === this.#lock.text;
		} catch {
			return false;
		}
	}

	/**
	 * Throws when this run took the lock and a different run took it over since (for example after this run was
	 * paused for hours). Each write that a snapshot or a prune depends on calls it first.
	 */
	requireLock(): void {
		if (this.#lock !== null && !this.#holdsLock()) {
			throw new Refusal(`A different run took over the lock of ${this.dir}. This run stops and changes nothing more.`);
		}
	}

	/**
	 * Takes the lock of the repository, so two runs of cron cannot write at the same time. The run touches the lock
	 * each 10 minutes. A different run takes over a lock that is stale:
	 * - a lock of a run on this computer whose process is not there;
	 * - a lock that nobody touched for 6 hours (a run that stopped on a different computer or container).
	 * On SIGINT or SIGTERM, the run removes its work in progress (`onInterrupt`) and releases the lock.
	 */
	lock(now: number): () => void {
		const path = join(this.dir, "lock");
		let fd: number;
		try {
			fd = openSync(path, "wx", 0o600);
		} catch {
			const stale = staleLock(path);
			if (stale === null) {
				throw new Refusal(
					`An other run holds the lock of ${this.dir}. If no run is active, delete ${path} and try again.`,
				);
			}
			if (!takeOver(path, stale)) throw new Refusal(`An other run holds the lock of ${this.dir}.`);
			try {
				fd = openSync(path, "wx", 0o600);
			} catch {
				throw new Refusal(`An other run holds the lock of ${this.dir}.`);
			}
		}
		// The id makes the text of each lock unique, so a run knows its own lock.
		const text = `${JSON.stringify({ pid: process.pid, host: hostname(), at: new Date(now).toISOString(), id: randomUUID() })}\n`;
		writeSync(fd, text);
		closeSync(fd);
		this.#lock = { path, text };
		const touch = setInterval(() => {
			// Touch only the own lock. A run that lost its lock stops at its next write (`requireLock`).
			if (!this.#holdsLock()) {
				clearInterval(touch);
				return;
			}
			try {
				const time = new Date();
				utimesSync(path, time, time);
			} catch {
				// The next touch tries again.
			}
		}, LOCK_TOUCH_MS);
		touch.unref();
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			clearInterval(touch);
			process.off("SIGINT", onSignal);
			process.off("SIGTERM", onSignal);
			// Never remove the lock of a different run that took over.
			if (this.#holdsLock()) rmSync(path, { force: true });
			this.#lock = null;
		};
		const onSignal = (signal: NodeJS.Signals) => {
			for (const cleanup of this.#interrupted) {
				try {
					cleanup();
				} catch {
					// The next prune removes what is left.
				}
			}
			release();
			process.exit(signal === "SIGINT" ? 130 : 143);
		};
		process.once("SIGINT", onSignal);
		process.once("SIGTERM", onSignal);
		return release;
	}

	/** Runs `cleanup` if SIGINT or SIGTERM stops the run while it holds the lock. Returns a function that cancels it. */
	onInterrupt(cleanup: () => void): () => void {
		this.#interrupted.add(cleanup);
		return () => this.#interrupted.delete(cleanup);
	}

	/** Removes a snapshot folder at once, for `onInterrupt`. The id comes from the CLI, not from a file. */
	removeSnapshotNow(snapshotId: string): void {
		rmSync(this.#path(`snapshots/${snapshotId}`), { recursive: true, force: true });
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
		if (!(await this.#place(temporary, path))) throw new Refusal(`The backup file ${relative} exists already.`);
	}

	/**
	 * Puts a finished temporary file at its name, and never replaces a file. Returns false when the name has a file.
	 *
	 * A run that lost its lock puts no file into the repository (`requireLock`). A run can stop for a long time between
	 * that check and the write, for example on a computer that sleeps. A hard link fails on a name that exists, so even
	 * then the file of the new run keeps its bytes. Only a blob file has the same name in two runs.
	 */
	async #place(temporary: string, path: string): Promise<boolean> {
		try {
			this.requireLock();
		} catch (error) {
			await unlink(temporary).catch(() => {});
			throw error;
		}
		return await placeFile(temporary, path);
	}

	/** Starts a file that the CLI writes in parts. The memory holds one part at a time. */
	async createWriter(relative: string, gzip: boolean): Promise<FileWriter> {
		const path = this.#path(relative);
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		await this.#inside(dirname(path), relative);
		const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
		const handle = await open(temporary, "wx", 0o600);
		const hash = createHash("sha256");
		const sealer = this.#key ? new Sealer(this.#key) : null;
		let bytes = 0;
		let members = 0;
		let state: "open" | "done" = "open";
		const put = async (chunks: Buffer[]) => {
			for (const chunk of chunks) {
				hash.update(chunk);
				bytes += chunk.length;
				for (let offset = 0; offset < chunk.length; ) {
					offset += (await handle.write(chunk, offset, chunk.length - offset)).bytesWritten;
				}
			}
		};
		const add = async (plain: Buffer) => {
			const data = gzip ? gzipSync(plain) : plain;
			members += 1;
			await put(sealer ? sealer.push(data) : [data]);
		};
		return {
			write: add,
			finish: async () => {
				if (gzip && members === 0) await add(Buffer.alloc(0));
				if (sealer) await put(sealer.finish());
				await handle.close();
				state = "done";
				if (await this.#place(temporary, path)) return { bytes, sha256: hash.digest("hex") };
				// A blob file has the same name in each snapshot, and the file that is there first stays.
				if (!relative.startsWith("blobs/")) throw new Refusal(`The backup file ${relative} exists already.`);
				return { bytes: (await stat(path)).size, sha256: await this.hashFile(relative) };
			},
			abort: async () => {
				if (state === "done") return;
				state = "done";
				await handle.close().catch(() => {});
				await unlink(temporary).catch(() => {});
			},
		};
	}

	/** Opens a file of the repository for a read: it must be in the repository, and not a symbolic link. */
	async #openRead(relative: string) {
		const path = this.#path(relative);
		if (!existsSync(path)) throw new Refusal(`The backup file ${relative} is missing.`);
		await this.#inside(path, relative);
		// O_NOFOLLOW refuses a link that somebody puts at the name after the check. Node has no call that opens a file
		// relative to a checked folder, so a changed folder can still point to a file with this name in a different
		// place. Only an encrypted repository proves the bytes of each file (AES-GCM).
		try {
			return await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ELOOP") {
				throw new Refusal(`The backup repository names a file outside the repository: ${relative.slice(0, 200)}.`);
			}
			throw new Refusal(`The backup file ${relative} is missing.`);
		}
	}

	/** The stored bytes of a file, in parts. With `expected`, the SHA-256 is checked at the end of the file. */
	async *#stored(relative: string, expected?: string): AsyncGenerator<Buffer> {
		const handle = await this.#openRead(relative);
		const hash = createHash("sha256");
		try {
			const buffer = Buffer.alloc(READ_BYTES);
			for (;;) {
				const { bytesRead } = await handle.read(buffer, 0, READ_BYTES, null);
				if (bytesRead === 0) break;
				const chunk = Buffer.from(buffer.subarray(0, bytesRead));
				hash.update(chunk);
				yield chunk;
			}
		} finally {
			await handle.close();
		}
		if (expected !== undefined && hash.digest("hex") !== expected) {
			throw new Refusal(`The backup file ${relative} changed after the backup: its SHA-256 does not match.`);
		}
	}

	/**
	 * The plain bytes of a file, in parts: opened, and unzipped with `gzip`. With `expected`, the SHA-256 of the stored
	 * bytes is checked at the end. A caller that must not act on a changed file checks it first with `checkFile`.
	 */
	async *readPlain(relative: string, gzip: boolean, expected?: string): AsyncGenerator<Buffer> {
		const key = this.#key;
		const stored = this.#stored(relative, expected);
		async function* opened(): AsyncGenerator<Buffer> {
			const opener = key ? new Opener(key, relative) : null;
			for await (const chunk of stored) yield* opener ? opener.push(chunk) : [chunk];
			if (opener) yield* opener.finish();
		}
		if (!gzip) {
			yield* opened();
			return;
		}
		const source = Readable.from(opened(), { objectMode: false });
		const gunzip = createGunzip();
		source.on("error", (error) => gunzip.destroy(error));
		source.pipe(gunzip);
		try {
			for await (const chunk of gunzip) yield chunk as Buffer;
		} catch (error) {
			if (error instanceof Refusal) throw error;
			throw new Refusal(`The backup file ${relative} is damaged.`);
		} finally {
			source.destroy();
		}
	}

	/** Reads a whole file as a stream: checks its SHA-256 and its encryption. Returns the count of plain bytes. */
	async checkFile(relative: string, expected: string, gzip = false): Promise<number> {
		let bytes = 0;
		for await (const chunk of this.readPlain(relative, gzip, expected)) bytes += chunk.length;
		return bytes;
	}

	/** The SHA-256 of the stored bytes of a file, read as a stream. */
	async hashFile(relative: string): Promise<string> {
		const hash = createHash("sha256");
		for await (const chunk of this.#stored(relative)) hash.update(chunk);
		return hash.digest("hex");
	}

	/** The JSON lines of a file, one at a time, so a large file is never in memory whole. */
	async *readJsonLinesStream<T>(relative: string, expected?: string): AsyncGenerator<T> {
		const decoder = new StringDecoder("utf8");
		let parts: string[] = [];
		const parse = (line: string): T => {
			try {
				return JSON.parse(line) as T;
			} catch {
				throw new Refusal(`The backup file ${relative} is damaged.`);
			}
		};
		for await (const chunk of this.readPlain(relative, true, expected)) {
			const text = decoder.write(chunk);
			let start = 0;
			for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
				parts.push(text.slice(start, end));
				const line = parts.join("");
				parts = [];
				if (line.length > 0) yield parse(line);
				start = end + 1;
			}
			if (start < text.length) parts.push(text.slice(start));
		}
		const line = parts.join("") + decoder.end();
		if (line.length > 0) yield parse(line);
	}

	/** A whole small file, such as a manifest. A large file goes through `readPlain`. */
	async read(relative: string): Promise<Buffer> {
		const handle = await this.#openRead(relative);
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

	/** Writes JSON lines, in parts of about 1 MiB, so a large list never becomes one string. */
	async writeJsonLines(relative: string, lines: Iterable<unknown>): Promise<{ bytes: number; sha256: string }> {
		const writer = await this.createWriter(relative, true);
		try {
			let part: string[] = [];
			let size = 0;
			for (const line of lines) {
				const text = JSON.stringify(line);
				part.push(text);
				size += text.length + 1;
				if (size >= READ_BYTES) {
					await writer.write(Buffer.from(`${part.join("\n")}\n`));
					part = [];
					size = 0;
				}
			}
			if (part.length > 0) await writer.write(Buffer.from(`${part.join("\n")}\n`));
			return await writer.finish();
		} catch (error) {
			await writer.abort();
			throw error;
		}
	}

	async readJsonLines<T>(relative: string, expected?: string): Promise<T[]> {
		const lines: T[] = [];
		for await (const line of this.readJsonLinesStream<T>(relative, expected)) lines.push(line);
		return lines;
	}

	async writeManifest(manifest: Manifest): Promise<void> {
		this.requireLock();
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
		this.requireLock();
		await this.removeOwnSnapshot(snapshotId);
	}

	/**
	 * Removes the snapshot folder of this run after a failure, also without the lock. The id is the id of this run:
	 * a run that takes over a lock starts hours later, and gives its snapshot a different id. Thus a run that lost its
	 * lock removes only its own files, and leaves no incomplete snapshot.
	 */
	async removeOwnSnapshot(snapshotId: string): Promise<void> {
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
		this.requireLock();
		const path = this.#path(relative);
		if (!existsSync(dirname(path))) return;
		await this.#inside(dirname(path), relative);
		await rm(path, { force: true });
	}

	async size(relative: string): Promise<number> {
		return (await stat(this.#path(relative))).size;
	}
}

/** A run touches its lock this often. */
const LOCK_TOUCH_MS = 10 * 60 * 1000;
/** A lock that nobody touched for this long is from a run that stopped. */
export const LOCK_STALE_MS = 6 * 60 * 60 * 1000;

/**
 * The text of the lock when it is stale, else null. A lock is stale when its run is on this computer and its
 * process is not there, or when nobody touched it for `LOCK_STALE_MS`.
 */
function staleLock(path: string): string | null {
	let text: string;
	let touched: number;
	try {
		text = readFileSync(path, "utf8");
		touched = statSync(path).mtimeMs;
	} catch {
		return null;
	}
	// The file system gives the time of the computer, so the check uses that clock.
	if (Date.now() - touched > LOCK_STALE_MS) return text;
	let lock: { pid?: unknown; host?: unknown };
	try {
		lock = JSON.parse(text) as typeof lock;
	} catch {
		return null;
	}
	if (typeof lock.pid !== "number" || lock.host !== hostname()) return null;
	try {
		process.kill(lock.pid, 0);
		return null;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH" ? text : null;
	}
}

/**
 * Moves a stale lock out of the way. Two runs can find the same stale lock: the rename lets only one of them move
 * it. A run that moved a fresh lock of a different run (its text is not the stale text) puts it back.
 */
/** The errors of `link` on a file system without hard links, for example exFAT or some network mounts. */
const HARD_LINK_UNSUPPORTED = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/**
 * Puts a finished temporary file at its name with a hard link, which fails when the name has a file. Returns false
 * when the name has a file. The temporary file goes in each case.
 */
async function placeFile(temporary: string, path: string): Promise<boolean> {
	try {
		try {
			await link(temporary, path);
			return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "EEXIST") return false;
			if (!HARD_LINK_UNSUPPORTED.has(code ?? "")) throw error;
		}
		// A file system without hard links: a rename, after a check for a file at the name. Node has no rename that
		// refuses a name that exists, so a short window stays here. A refusal would stop backups to exFAT and to
		// some network mounts. The worst result is a changed SHA-256 of one blob file, which `verify` finds.
		if (existsSync(path)) return false;
		await rename(temporary, path);
		return true;
	} finally {
		await unlink(temporary).catch(() => {});
	}
}

function takeOver(path: string, stale: string): boolean {
	const aside = `${path}.stale-${randomUUID()}`;
	try {
		renameSync(path, aside);
	} catch {
		return false;
	}
	let moved: string | null = null;
	try {
		moved = readFileSync(aside, "utf8");
	} catch {
		// Not readable: treat it as the lock of a different run.
	}
	if (moved !== stale) {
		try {
			linkSync(aside, path);
		} catch (error) {
			// A third run holds the lock now. The run of the moved lock stops at its next write (`requireLock`).
			// A file system without hard links gets the lock back with a rename, if the name is free.
			if (!HARD_LINK_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? "") || existsSync(path)) {
				rmSync(aside, { force: true });
				return false;
			}
			try {
				renameSync(aside, path);
			} catch {
				// The moved lock is lost. The run of that lock stops at its next write.
			}
		}
		rmSync(aside, { force: true });
		return false;
	}
	rmSync(aside, { force: true });
	return true;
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

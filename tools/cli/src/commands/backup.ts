// `asterra backup`, `backup list`, `backup verify` and `backup prune`. They need no wrangler and no Cloudflare
// login: they call the instance with an API token of the owner (ASTERRA_TOKEN), so cron can run them.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { InstanceApi, type Kind, type ListedObject, type Owner, SetupApi } from "../backup/api.ts";
import {
	type BlobEntry,
	type FileWriter,
	type Manifest,
	type ManifestObject,
	Repo,
	snapshotIdOf,
} from "../backup/repo.ts";
import { type Context, say } from "../context.ts";
import { ApiRefusal, Refusal } from "../errors.ts";
import type { Flags } from "../session.ts";

/** The bytes of one page of an export. */
const PAGE_BYTES = 1024 * 1024;
/** The blobs that download at the same time. Each download holds one part (8 MiB) in memory. */
const BLOB_PARALLEL = 4;
/**
 * The tries to read an object with no change between its pages. After them, the CLI reads it with `allow_changes`,
 * and the manifest marks it `consistent: false`.
 */
const OBJECT_TRIES = 3;
/** The tries to read a blob that changes during its download. */
const BLOB_TRIES = 3;
/** The ids that the instance gives go into file names, so they must be plain. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** True for a refusal of the instance because the object or the blob is not there (any more). */
function isGone(error: unknown): boolean {
	return error instanceof ApiRefusal && error.status === 404;
}

export interface BackupFlags extends Flags {
	repo?: string | undefined;
	url?: string | undefined;
	keep?: number | undefined;
	user?: string | undefined;
	snapshot?: string | undefined;
	passphraseFile?: string | undefined;
	/** False with --no-safety-backup. */
	safetyBackup?: boolean | undefined;
	/** restore: the team mailbox to restore, by its address or its id. */
	teamMailbox?: string | undefined;
	/** restore: the shared drive to restore, by its name or its id. */
	sharedDrive?: string | undefined;
	/** restore: the room to restore, by its name or its id. */
	room?: string | undefined;
	/** restore: mail, drive and calendar, with commas between them. */
	only?: string | undefined;
	/** undelete: the primary address in place of the primary of the snapshot. */
	address?: string | undefined;
	/** undelete: the aliases in place of the aliases of the snapshot, with commas between them. */
	aliases?: string | undefined;
	/** restore: rebuild a lost instance into a new, empty install. */
	instance?: boolean | undefined;
	/** restore --instance: the ENCRYPTION_KEY of the snapshot is lost. */
	lostEncryptionKey?: boolean | undefined;
}

export function repoDirOf(ctx: Context, flags: BackupFlags): string {
	const dir = flags.repo ?? ctx.env.ASTERRA_BACKUP_REPO;
	if (!dir) throw new Refusal("Give the backup repository with --repo <dir>, or set ASTERRA_BACKUP_REPO.");
	return dir;
}

export function passphraseOf(ctx: Context, flags: BackupFlags): string | null {
	if (flags.passphraseFile !== undefined) {
		let text: string;
		try {
			text = readFileSync(flags.passphraseFile, "utf8");
		} catch {
			throw new Refusal(`Cannot read the passphrase file ${flags.passphraseFile}.`);
		}
		const passphrase = text.replace(/\r?\n$/, "");
		if (passphrase.length === 0) throw new Refusal(`The passphrase file ${flags.passphraseFile} is empty.`);
		return passphrase;
	}
	const passphrase = ctx.env.ASTERRA_BACKUP_PASSPHRASE;
	return passphrase === undefined || passphrase.length === 0 ? null : passphrase;
}

/** The origin of the instance from --url, ASTERRA_URL or --hostname. */
function originOf(ctx: Context, flags: BackupFlags): string {
	const raw = flags.url ?? ctx.env.ASTERRA_URL ?? (flags.hostname ? `https://${flags.hostname}` : undefined);
	if (!raw) throw new Refusal("Give the address of the instance with --url https://<host>, or set ASTERRA_URL.");
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Refusal(`${raw} is not a URL.`);
	}
	const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
	if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
		throw new Refusal(`${raw} must start with https:// (http:// only for localhost).`);
	}
	return url.origin;
}

/** The API of the instance: its origin from --url, ASTERRA_URL or --hostname, and the token from ASTERRA_TOKEN. */
export function instanceApiOf(ctx: Context, flags: BackupFlags): InstanceApi {
	const origin = originOf(ctx, flags);
	const token = ctx.env.ASTERRA_TOKEN;
	if (!token) {
		throw new Refusal(
			"Set ASTERRA_TOKEN to an API token of the owner with the scope backups.read (and backups.restore for a restore).",
		);
	}
	return new InstanceApi(ctx, origin, token);
}

/** The rebuild routes of a new instance, with its SETUP_TOKEN from ASTERRA_SETUP_TOKEN. */
export function setupApiOf(ctx: Context, flags: BackupFlags): SetupApi {
	const origin = originOf(ctx, flags);
	const token = ctx.env.ASTERRA_SETUP_TOKEN;
	if (!token) {
		throw new Refusal("Set ASTERRA_SETUP_TOKEN to the SETUP_TOKEN Worker secret of the new instance.");
	}
	return new SetupApi(ctx, origin, token);
}

async function pool<T>(items: readonly T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const runners = Array.from({ length: Math.min(size, items.length) }, async () => {
		while (next < items.length) {
			const item = items[next++] as T;
			await work(item);
		}
	});
	await Promise.all(runners);
}

/** What a snapshot copies: the whole instance, one principal, or one team mailbox, shared drive or room. */
export type SnapshotTarget =
	| { type: "instance" }
	| { type: "user"; principal_id: string }
	| { type: "object"; kind: Kind; id: string };

/**
 * Throws unless the instance listed only this object. An instance of a release before `object_id` lists each object,
 * and cannot restore a team mailbox, a shared drive or a room.
 */
export function requireOneObject(objects: readonly { kind: Kind; id: string }[], wanted: { kind: Kind; id: string }) {
	if (objects.length !== 1 || objects[0]?.kind !== wanted.kind || objects[0]?.id !== wanted.id) {
		throw new Refusal(
			"The instance did not list only this object. Its release is older than this CLI, and it cannot restore a team mailbox, a shared drive or a room. Upgrade the instance first.",
		);
	}
}

/** Each object of the backup: the top objects, and the documents of each drive. */
async function listAll(api: InstanceApi, target: SnapshotTarget) {
	const objects: ListedObject[] = [];
	const owners = new Map<string, Owner>();
	const take = async (input: { parent?: string; principal_id?: string; object_id?: string }) => {
		let cursor: string | undefined;
		do {
			const page = await api.listObjects({ ...input, ...(cursor ? { cursor } : {}) });
			objects.push(...page.objects);
			for (const owner of page.owners) owners.set(owner.id, owner);
			cursor = page.next_cursor ?? undefined;
		} while (cursor);
	};
	await take(
		target.type === "instance"
			? {}
			: target.type === "user"
				? { principal_id: target.principal_id }
				: { object_id: target.id },
	);
	if (target.type === "object") requireOneObject(objects, target);
	for (const object of [...objects]) {
		if (object.has_children) await take({ parent: `${object.kind}:${object.id}` });
	}
	return { objects, owners: [...owners.values()] };
}

/** The file name of an object in a snapshot. */
function objectFile(snapshotId: string, kind: Kind, id: string, suffix: string): string {
	if (!SAFE_ID.test(kind) || !SAFE_ID.test(id))
		throw new Refusal(`The instance gave an object id that is not plain: ${id}.`);
	return `snapshots/${snapshotId}/objects/${kind}/${id}.ndjson.gz${suffix}`;
}

/** True for a refusal of the instance because the object or the blob changed during the read. */
function isChanged(error: unknown): boolean {
	return error instanceof ApiRefusal && error.code === "conflict";
}

/**
 * Downloads one blob into the repository, part by part. Each part asks for the etag of the first part, so a blob that
 * changes during the download is read again from the start. The entry gets the size, the etag and the file of the
 * version that the CLI read. Returns false when the blob is gone.
 */
async function downloadBlob(api: InstanceApi, repo: Repo, entry: BlobEntry): Promise<boolean> {
	for (let attempt = 1; ; attempt++) {
		let etag: string | undefined = attempt === 1 ? entry.etag : undefined;
		let writer: FileWriter | null = null;
		try {
			let offset = 0;
			let size = 0;
			do {
				const part = await api.readBlob({ key: entry.key, offset, ...(etag ? { etag } : {}) });
				if (writer === null) {
					etag = part.etag;
					size = part.size;
					entry.etag = part.etag;
					entry.size = part.size;
					entry.file = repo.blobPath(entry.key, part.etag);
					// A second snapshot can have this version already.
					if (repo.has(entry.file)) return true;
					writer = await repo.createWriter(entry.file, false);
				}
				const bytes = Buffer.from(part.content_base64, "base64");
				if (bytes.length === 0 && offset < size) throw new Refusal(`The instance sent no bytes of ${entry.key}.`);
				await writer.write(bytes);
				offset += bytes.length;
			} while (offset < size);
			entry.sha256 = (await (writer as FileWriter).finish()).sha256;
			return true;
		} catch (error) {
			await writer?.abort();
			if (isGone(error)) return false;
			if (isChanged(error) && attempt < BLOB_TRIES) continue;
			throw error;
		}
	}
}

/** Writes the export of one object into a file, page by page. Returns null when the object is gone. */
async function exportObjectFile(
	api: InstanceApi,
	repo: Repo,
	object: ListedObject,
	file: string,
): Promise<{
	written: { bytes: number; sha256: string };
	schemaVersion: number;
	rows: number;
	consistent: boolean;
} | null> {
	for (let attempt = 1; ; attempt++) {
		// The last try reads the pages also when the object changes, so a busy object still gets a backup.
		const allowChanges = attempt > OBJECT_TRIES;
		const writer = await repo.createWriter(file, true);
		// The API retries a page whose answer it lost. With the key, a retried first page uses the same snapshot.
		const idempotencyKey = randomUUID();
		try {
			let cursor: string | undefined;
			let header: { t?: string; schema_version?: number } | undefined;
			let end: { t?: string; tables?: Record<string, number> } | undefined;
			do {
				const page = await api.exportObject({
					kind: object.kind,
					id: object.id,
					max_bytes: PAGE_BYTES,
					...(cursor ? { cursor } : { idempotency_key: idempotencyKey }),
					...(allowChanges ? { allow_changes: true } : {}),
				});
				if (page.records.length > 0) {
					header ??= page.records[0] as typeof header;
					end = page.records.at(-1) as typeof end;
					await writer.write(Buffer.from(`${page.records.map((record) => JSON.stringify(record)).join("\n")}\n`));
				}
				cursor = page.next_cursor ?? undefined;
			} while (cursor);
			if (header?.t !== "header" || end?.t !== "end") {
				throw new Refusal(`The export of ${object.kind} ${object.id} is not complete.`);
			}
			return {
				written: await writer.finish(),
				schemaVersion: header.schema_version ?? 0,
				rows: Object.values(end.tables ?? {}).reduce((sum, n) => sum + n, 0),
				consistent: !allowChanges,
			};
		} catch (error) {
			await writer.abort();
			if (isGone(error)) return null;
			if (isChanged(error) && !allowChanges) {
				// A short wait lets a burst of writes (for example, new mail) end before the next try.
				await api.wait(2000 * attempt);
				continue;
			}
			throw error;
		}
	}
}

/** The SHA-256 of each blob file of the newest complete snapshot, so a new backup need not read the files again. */
async function knownBlobs(repo: Repo): Promise<Map<string, string>> {
	const newest = (await repo.snapshots()).at(-1);
	if (newest === undefined) return new Map();
	const manifest = await repo.readManifest(newest);
	const entries = await repo.readJsonLines<BlobEntry>(manifest.blob_index.file, manifest.blob_index.sha256);
	return new Map(entries.map((entry) => [entry.file, entry.sha256]));
}

export interface SnapshotResult {
	manifest: Manifest;
	newBlobs: number;
	newBytes: number;
}

/**
 * Writes one snapshot of the instance, of one principal or of one object into the repository. The manifest is
 * written last, so a run that fails leaves no snapshot that `list` or `restore` would use.
 */
export async function writeSnapshot(
	ctx: Context,
	api: InstanceApi,
	repo: Repo,
	options: { target: SnapshotTarget; reason?: "pre-restore"; cliVersion: string },
): Promise<SnapshotResult> {
	const started = ctx.now();
	let snapshotId = snapshotIdOf(started);
	for (let n = 2; (await repo.snapshotDirs()).includes(snapshotId); n++) snapshotId = `${snapshotIdOf(started)}-${n}`;
	const id = snapshotId;
	const forget = repo.onInterrupt(() => repo.removeSnapshotNow(id));
	try {
		const instance = await api.instance();
		if (instance.format_version !== 1) {
			throw new Refusal(`The instance has backup format ${instance.format_version}. Use the CLI of its release.`);
		}
		const { objects, owners } = await listAll(api, options.target);
		const entries: ManifestObject[] = [];
		// An object or a blob that somebody deleted after the list is not an error: the snapshot notes it.
		const gone: { kind: string; id: string }[] = [];
		for (const object of objects) {
			const file = objectFile(snapshotId, object.kind, object.id, repo.suffix);
			const result = await exportObjectFile(api, repo, object, file);
			if (result === null) {
				gone.push({ kind: object.kind, id: object.id });
				continue;
			}
			entries.push({
				kind: object.kind,
				id: object.id,
				owner_id: object.owner_id,
				parent: object.parent,
				file,
				bytes: result.written.bytes,
				sha256: result.written.sha256,
				schema_version: result.schemaVersion,
				rows: result.rows,
				blob_prefixes: object.blob_prefixes,
				...(result.consistent ? {} : { consistent: false as const }),
			});
		}

		const known = await knownBlobs(repo);
		const blobs: BlobEntry[] = [];
		const prefixes = [...new Set(objects.flatMap((object) => object.blob_prefixes))];
		for (const prefix of prefixes) {
			let cursor: string | undefined;
			do {
				const page = await api.listBlobs({ prefix, ...(cursor ? { cursor } : {}) });
				for (const blob of page.blobs) blobs.push({ ...blob, file: repo.blobPath(blob.key, blob.etag), sha256: "" });
				cursor = page.next_cursor ?? undefined;
			} while (cursor);
		}
		let newBlobs = 0;
		let newBytes = 0;
		const missing = new Set<BlobEntry>();
		const copy = async (entry: BlobEntry) => {
			if (repo.has(entry.file)) {
				entry.sha256 = known.get(entry.file) ?? (await repo.hashFile(entry.file));
				return;
			}
			if (!(await downloadBlob(api, repo, entry))) {
				missing.add(entry);
				gone.push({ kind: "blob", id: entry.key });
				return;
			}
			if (entry.sha256 === "") entry.sha256 = known.get(entry.file) ?? (await repo.hashFile(entry.file));
			else {
				newBlobs += 1;
				newBytes += entry.size;
			}
		};
		await pool(blobs, BLOB_PARALLEL, copy);
		const kept = blobs.filter((entry) => !missing.has(entry));
		const blobIndexFile = `snapshots/${snapshotId}/blobs.ndjson.gz${repo.suffix}`;
		const index = await repo.writeJsonLines(blobIndexFile, kept);
		const manifest: Manifest = {
			format: 1,
			snapshot_id: snapshotId,
			started_at: new Date(started).toISOString(),
			finished_at: new Date(ctx.now()).toISOString(),
			cli_version: options.cliVersion,
			scope: options.target,
			...(options.reason ? { reason: options.reason } : {}),
			instance: {
				origin: api.origin,
				d1_migrations: instance.d1_migrations,
				encryption_key_id: instance.encryption_key_id,
			},
			owners,
			objects: entries,
			blob_index: {
				file: blobIndexFile,
				sha256: index.sha256,
				count: kept.length,
				bytes: kept.reduce((sum, blob) => sum + blob.size, 0),
			},
			excluded: instance.excluded,
			...(gone.length > 0 ? { gone } : {}),
		};
		await repo.writeManifest(manifest);
		return { manifest, newBlobs, newBytes };
	} catch (error) {
		// The blobs stay: each is complete, and the next run uses them. The snapshot folder is the folder of this run,
		// so a run that lost its lock removes it too. A failed removal must not hide the first error.
		await repo.removeOwnSnapshot(snapshotId).catch(() => {});
		throw error;
	} finally {
		forget();
	}
}

function megabytes(bytes: number): string {
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function openForWrite(ctx: Context, flags: BackupFlags) {
	const dir = repoDirOf(ctx, flags);
	const passphrase = passphraseOf(ctx, flags);
	const { repo, created, exposed } = await Repo.open(dir, passphrase, { create: true, now: ctx.now() });
	warnExposed(ctx, dir, exposed);
	if (created) {
		say(ctx, `Made the backup repository ${dir} (${repo.encrypted ? "encrypted" : "not encrypted"}).`);
		if (!repo.encrypted) {
			ctx.io.err(
				"asterra: warning: this repository is not encrypted. Set ASTERRA_BACKUP_PASSPHRASE before the first backup to encrypt a new repository.\n",
			);
		}
	}
	return repo;
}

/**
 * Keeps the `keep` newest instance snapshots. A user snapshot (a safety snapshot or `backup --user`) stays while it is
 * newer than the oldest kept instance snapshot, so the user snapshots do not push out the instance snapshots. Removes
 * each other snapshot, each incomplete snapshot and each blob that no kept snapshot uses.
 */
export async function prune(ctx: Context, repo: Repo, keep: number): Promise<void> {
	const manifests = new Map<string, Manifest>();
	for (const id of await repo.snapshots()) manifests.set(id, await repo.readManifest(id));
	const instances = [...manifests.keys()].filter((id) => manifests.get(id)?.scope.type === "instance");
	const keptInstances = instances.slice(Math.max(0, instances.length - keep));
	const oldest = keptInstances[0] ?? "";
	const kept = [...manifests.keys()].filter((id) => keptInstances.includes(id) || id > oldest);
	const removed = (await repo.snapshotDirs()).filter((id) => !kept.includes(id));
	repo.requireLock();
	for (const id of removed) await repo.removeSnapshot(id);
	const used = new Set<string>();
	for (const id of kept) {
		const manifest = manifests.get(id) as Manifest;
		for (const entry of await repo.readJsonLines<BlobEntry>(manifest.blob_index.file, manifest.blob_index.sha256)) {
			used.add(entry.file);
		}
	}
	let blobs = 0;
	for (const file of await repo.blobFiles()) {
		if (used.has(file)) continue;
		await repo.remove(file);
		blobs += 1;
	}
	const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
	say(
		ctx,
		`Kept ${count(kept.length, "snapshot")}. Removed ${count(removed.length, "snapshot")} and ${count(blobs, "blob")} that no snapshot uses.`,
	);
}

export async function backup(
	ctx: Context,
	flags: BackupFlags,
	sub: string | undefined,
	cliVersion: string,
): Promise<void> {
	switch (sub) {
		case undefined:
			return await backupNow(ctx, flags, cliVersion);
		case "list":
			return await list(ctx, flags);
		case "verify":
			return await verify(ctx, flags);
		case "prune": {
			if (flags.keep === undefined) throw new Refusal("backup prune needs --keep <n>.");
			const repo = await openExisting(ctx, flags);
			const release = repo.lock(ctx.now());
			try {
				return await prune(ctx, repo, flags.keep);
			} finally {
				release();
			}
		}
		default:
			throw new Refusal(`Unknown backup command "${sub}". Use backup, backup list, backup verify or backup prune.`);
	}
}

async function backupNow(ctx: Context, flags: BackupFlags, cliVersion: string): Promise<void> {
	const api = instanceApiOf(ctx, flags);
	const repo = await openForWrite(ctx, flags);
	const release = repo.lock(ctx.now());
	try {
		const target: SnapshotTarget =
			flags.user === undefined
				? { type: "instance" }
				: { type: "user", principal_id: await principalOf(api, flags.user) };
		const result = await writeSnapshot(ctx, api, repo, { target, cliVersion });
		const { manifest } = result;
		say(
			ctx,
			`Snapshot ${manifest.snapshot_id}: ${manifest.objects.length} objects, ${manifest.blob_index.count} blobs (${result.newBlobs} new, ${megabytes(result.newBytes)}).`,
		);
		const changing = manifest.objects.filter((object) => object.consistent === false);
		if (changing.length > 0) {
			ctx.io.err(
				`asterra: warning: ${changing.length} objects kept changing during the backup, so their copy can miss some rows: ${changing.map((object) => `${object.kind} ${object.id}`).join(", ")}.\n`,
			);
		}
		if (manifest.gone && manifest.gone.length > 0) {
			say(
				ctx,
				`${manifest.gone.length} objects or blobs were deleted during the backup. The snapshot does not have them.`,
			);
		}
		if (flags.keep !== undefined) await prune(ctx, repo, flags.keep);
	} finally {
		release();
	}
}

/** The id of the principal with this address, from the instance. */
async function principalOf(api: InstanceApi, address: string): Promise<string> {
	const wanted = address.trim().toLowerCase();
	let cursor: string | undefined;
	do {
		const page = await api.listObjects(cursor ? { cursor } : {});
		const owner = page.owners.find((entry) => entry.addresses.some((item) => item.toLowerCase() === wanted));
		if (owner) return owner.id;
		cursor = page.next_cursor ?? undefined;
	} while (cursor);
	throw new Refusal(`The instance has no person or agent with the address ${address}.`);
}

/** Opens a repository that exists, and warns when other users of the computer can read its plain data. */
export async function openExisting(ctx: Context, flags: BackupFlags): Promise<Repo> {
	const dir = repoDirOf(ctx, flags);
	const { repo, exposed } = await Repo.open(dir, passphraseOf(ctx, flags), { create: false, now: ctx.now() });
	warnExposed(ctx, dir, exposed);
	return repo;
}

function warnExposed(ctx: Context, dir: string, exposed: boolean): void {
	if (!exposed) return;
	ctx.io.err(
		`asterra: warning: ${dir} is not encrypted, and other users of this computer can open it. To stop this, run: chmod -R go-rwx ${dir}\n`,
	);
}

async function list(ctx: Context, flags: BackupFlags): Promise<void> {
	const repo = await openExisting(ctx, flags);
	const ids = await repo.snapshots();
	if (ids.length === 0) {
		say(ctx, "The repository has no complete snapshot.");
		return;
	}
	say(ctx, "SNAPSHOT               SCOPE      OBJECTS  BLOBS   BLOB SIZE");
	for (const id of ids) {
		const manifest = await repo.readManifest(id);
		const scope =
			manifest.scope.type === "instance"
				? "instance"
				: manifest.reason === "pre-restore"
					? "safety"
					: manifest.scope.type;
		say(
			ctx,
			`${id.padEnd(22)} ${scope.padEnd(10)} ${String(manifest.objects.length).padStart(7)}  ${String(manifest.blob_index.count).padStart(5)}  ${megabytes(manifest.blob_index.bytes).padStart(10)}`,
		);
	}
}

/** Reads each file of a snapshot and checks its SHA-256 and its encryption. Throws when a file is missing or changed. */
async function verify(ctx: Context, flags: BackupFlags): Promise<void> {
	const repo = await openExisting(ctx, flags);
	const id = await repo.pickSnapshot(flags.snapshot);
	const manifest = await repo.readManifest(id);
	const problems: string[] = [];
	for (const object of manifest.objects) {
		try {
			// The SHA-256 first: it names a changed file better than an error of gzip.
			await repo.checkFile(object.file, object.sha256);
			let first: string | undefined;
			let last: string | undefined;
			for await (const record of repo.readJsonLinesStream<{ t: string }>(object.file, object.sha256)) {
				first ??= record.t;
				last = record.t;
			}
			if (first !== "header" || last !== "end") problems.push(`${object.file} is not complete`);
		} catch (error) {
			problems.push(error instanceof Error ? error.message : String(error));
		}
	}
	let blobs: BlobEntry[] = [];
	try {
		blobs = await repo.readJsonLines<BlobEntry>(manifest.blob_index.file, manifest.blob_index.sha256);
	} catch (error) {
		problems.push(error instanceof Error ? error.message : String(error));
	}
	for (const blob of blobs) {
		try {
			const size = await repo.checkFile(blob.file, blob.sha256);
			if (size !== blob.size) throw new Refusal(`The blob ${blob.key} has ${size} bytes, not ${blob.size}.`);
		} catch (error) {
			problems.push(error instanceof Error ? error.message : String(error));
		}
	}
	if (problems.length > 0) {
		for (const problem of problems.slice(0, 20)) ctx.io.err(`asterra: ${problem}\n`);
		throw new Refusal(`The snapshot ${id} has ${problems.length} problems.`);
	}
	say(ctx, `The snapshot ${id} is good: ${manifest.objects.length} objects and ${blobs.length} blobs.`);
}

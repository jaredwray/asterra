import { createHash } from "node:crypto";
// `asterra restore --user <address>`: puts the mail, the drive (with its docs and sheets) and the calendar of one
// person or agent back from a snapshot. It replaces what the instance has now. Before it, the CLI writes a safety
// snapshot of that principal into the same repository, so a restore can be undone with a second restore.
import type { BackupRecord, DdlItem, InstanceApi, Kind } from "../backup/api.ts";
import type { BlobEntry, ManifestObject, Repo } from "../backup/repo.ts";
import { type Context, say } from "../context.ts";
import { ApiRefusal, Refusal } from "../errors.ts";
import { type BackupFlags, instanceApiOf, openExisting, writeSnapshot } from "./backup.ts";
import { erasedRefusal, liveOwner } from "./undelete.ts";

/** The order of a restore: a document needs the restored drive, which names it. */
const ORDER: readonly Kind[] = ["mailbox", "drive", "document", "calendar"];

/** The most bytes of JSON in one `restore_rows` call, and the most records. */
const BATCH_BYTES = 2 * 1024 * 1024;
const BATCH_RECORDS = 5000;

/** The largest part of a blob in one call. Each part but the last must have at least 5 MiB. */
const BLOB_PART_BYTES = 8 * 1024 * 1024;

/**
 * Splits the records of an object into batches of at most `BATCH_BYTES` (a row larger than that goes alone). A
 * `rows` record with many rows becomes more records of the same table. It reads the records as a stream, and holds
 * one batch at a time.
 */
export async function* batches(
	records: AsyncIterable<BackupRecord> | Iterable<BackupRecord>,
): AsyncGenerator<BackupRecord[]> {
	const out: BackupRecord[][] = [];
	let current: BackupRecord[] = [];
	let size = 0;
	const push = (record: BackupRecord, bytes: number) => {
		if (current.length > 0 && (size + bytes > BATCH_BYTES || current.length >= BATCH_RECORDS)) {
			out.push(current);
			current = [];
			size = 0;
		}
		current.push(record);
		size += bytes;
	};
	for await (const record of records) {
		yield* out.splice(0);
		if (record.t === "header" || record.t === "ddl") continue;
		if (record.t !== "rows") {
			push(record, JSON.stringify(record).length);
			continue;
		}
		const rows = record.rows as unknown[][];
		let chunk: unknown[][] = [];
		let chunkBytes = 0;
		for (const row of rows) {
			const bytes = JSON.stringify(row).length + 1;
			if (chunk.length > 0 && chunkBytes + bytes > BATCH_BYTES / 2) {
				push({ ...record, rows: chunk }, chunkBytes);
				chunk = [];
				chunkBytes = 0;
			}
			chunk.push(row);
			chunkBytes += bytes;
		}
		if (chunk.length > 0) push({ ...record, rows: chunk }, chunkBytes);
	}
	yield* out.splice(0);
	if (current.length > 0) yield current;
}

/** The plain bytes of a blob file in parts of `BLOB_PART_BYTES`, and a flag on the last part. */
async function* blobParts(repo: Repo, blob: BlobEntry): AsyncGenerator<{ bytes: Buffer; last: boolean }> {
	let pending: Buffer[] = [];
	let pendingBytes = 0;
	let sent = false;
	for await (const chunk of repo.readPlain(blob.file, false, blob.sha256)) {
		pending.push(chunk);
		pendingBytes += chunk.length;
		// A part goes out only when more bytes follow, so the last part has its flag.
		while (pendingBytes > BLOB_PART_BYTES) {
			const all = Buffer.concat(pending);
			yield { bytes: all.subarray(0, BLOB_PART_BYTES), last: false };
			sent = true;
			pending = [all.subarray(BLOB_PART_BYTES)];
			pendingBytes -= BLOB_PART_BYTES;
		}
	}
	if (pendingBytes > 0 || !sent) yield { bytes: Buffer.concat(pending), last: true };
}

/** One call that writes a blob or one part of it: `backups.write_blob`, or the blob route of a rebuild. */
type BlobWrite = (input: {
	key: string;
	content_base64: string;
	part_number?: number;
	upload_id?: string;
	complete?: { part_number: number; etag: string }[];
}) => Promise<{ upload_id: string | null; etag: string | null }>;

/** True when the instance has the blob with this size and this SHA-256 of its plain bytes. */
type BlobCheck = (key: string, size: number, sha256: string) => Promise<boolean>;

/** Uploads one blob from its file, part by part. The file was checked before the restore changed anything. */
export async function uploadBlob(write: BlobWrite, isThere: BlobCheck, repo: Repo, blob: BlobEntry): Promise<void> {
	const key = blob.key;
	if (blob.size <= BLOB_PART_BYTES) {
		const chunks: Buffer[] = [];
		for await (const chunk of repo.readPlain(blob.file, false, blob.sha256)) chunks.push(chunk);
		const bytes = Buffer.concat(chunks);
		repo.requireLock();
		await write({ key, content_base64: bytes.toString("base64") });
		return;
	}
	const parts: { part_number: number; etag: string }[] = [];
	const plain = createHash("sha256");
	let uploadId: string | undefined;
	let number = 0;
	for await (const part of blobParts(repo, blob)) {
		number += 1;
		plain.update(part.bytes);
		const input = {
			key,
			content_base64: part.bytes.toString("base64"),
			part_number: number,
			...(uploadId ? { upload_id: uploadId } : {}),
			...(part.last ? { complete: parts } : {}),
		};
		let result: Awaited<ReturnType<BlobWrite>>;
		try {
			repo.requireLock();
			result = await write(input);
		} catch (error) {
			// The answer of a complete call can get lost, and its retry then finds no upload. The blob is there if R2
			// has it with the same bytes.
			if (part.last && error instanceof ApiRefusal && error.code === "conflict") {
				if (await isThere(key, blob.size, plain.digest("hex"))) return;
			}
			throw error;
		}
		uploadId = result.upload_id ?? undefined;
		if (!part.last) {
			if (result.etag === null || uploadId === undefined)
				throw new Refusal(`The instance did not take a part of ${key}.`);
			parts.push({ part_number: number, etag: result.etag });
		}
	}
}

/** True when the instance has the blob with this size and this SHA-256 of its bytes. */
async function hasBlob(api: InstanceApi, key: string, size: number, sha256: string): Promise<boolean> {
	const page = await api.listBlobs({ prefix: key });
	const found = page.blobs.find((blob) => blob.key === key && blob.size === size);
	if (!found) return false;
	const hash = createHash("sha256");
	for (let offset = 0; offset < size; offset += BLOB_PART_BYTES) {
		try {
			const part = await api.readBlob({ key, offset, length: BLOB_PART_BYTES, etag: found.etag });
			hash.update(Buffer.from(part.content_base64, "base64"));
		} catch (error) {
			if (error instanceof ApiRefusal && (error.code === "conflict" || error.code === "not_found")) return false;
			throw error;
		}
	}
	return hash.digest("hex") === sha256;
}

type BlobList = (input: {
	prefix: string;
	cursor?: string;
}) => Promise<{ blobs: { key: string; size: number }[]; next_cursor: string | null }>;

/** The blobs that the instance has under each prefix, with their sizes. */
export async function presentBlobs(list: BlobList, prefixes: readonly string[]): Promise<Map<string, number>> {
	const keys = new Map<string, number>();
	for (const prefix of prefixes) {
		let cursor: string | undefined;
		do {
			const page = await list({ prefix, ...(cursor ? { cursor } : {}) });
			for (const blob of page.blobs) keys.set(blob.key, blob.size);
			cursor = page.next_cursor ?? undefined;
		} while (cursor);
	}
	return keys;
}

/** The data that `--only` names, and the kinds of each. A doc or a sheet goes with its drive. */
const ONLY: Record<string, readonly Kind[]> = {
	mail: ["mailbox"],
	drive: ["drive", "document"],
	calendar: ["calendar"],
};

export async function restore(ctx: Context, flags: BackupFlags, cliVersion: string): Promise<void> {
	if (flags.user === undefined) throw new Refusal("restore needs --user <address>: the person or agent to restore.");
	if (flags.lostEncryptionKey) throw new Refusal("--lost-encryption-key goes only with --instance.");
	const only = flags.only === undefined ? Object.keys(ONLY) : flags.only.split(",").map((part) => part.trim());
	const unknown = only.filter((part) => !Object.hasOwn(ONLY, part));
	if (unknown.length > 0 || only.length === 0) {
		throw new Refusal(
			`--only takes mail, drive and calendar, with commas between them. "${unknown.join(",")}" is not one.`,
		);
	}
	const kinds = new Set(only.flatMap((part) => ONLY[part] ?? []));
	const api = instanceApiOf(ctx, flags);
	const repo = await openExisting(ctx, flags);
	// Without --snapshot, the newest instance snapshot: a second try after a failed restore uses the same snapshot.
	const snapshotId = await repo.pickSnapshot(flags.snapshot, { instanceOnly: true });
	const manifest = await repo.readManifest(snapshotId);
	const wanted = flags.user.trim().toLowerCase();
	const owner = manifest.owners.find((entry) => entry.addresses.some((address) => address.toLowerCase() === wanted));
	if (!owner) {
		throw new Refusal(
			`The snapshot ${snapshotId} has no person or agent with the address ${flags.user}. If they were deleted before this snapshot, give --snapshot of an older one.`,
		);
	}
	// A deleted person comes back first: their data stays, and a restore of it waits for the undelete.
	const live = await liveOwner(api, owner.id);
	if (live === null) {
		throw new Refusal(
			`${owner.name} (${owner.id}) is not in the directory of the instance. To bring back a lost instance, use restore --instance.`,
		);
	}
	if (live.deleted && live.erased) throw erasedRefusal(owner);
	if (live.deleted) {
		throw new Refusal(
			`${owner.name} is deleted on the instance. Bring them back first: asterra undelete --user ${flags.user}. Their data was not erased, so a restore after it is necessary only to roll it back to this snapshot.`,
		);
	}
	const objects = manifest.objects
		.filter(
			(object) =>
				kinds.has(object.kind) &&
				((object.owner_id === owner.id && object.kind !== "document") ||
					(object.kind === "document" && object.parent === `drive:${owner.id}`)),
		)
		.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
	if (objects.length === 0) throw new Refusal(`The snapshot ${snapshotId} has no data of ${flags.user} to restore.`);

	const documents = objects.filter((object) => object.kind === "document").length;
	const parts = [
		kinds.has("mailbox") ? "their mail" : null,
		kinds.has("drive") ? `their drive (with ${documents} docs and sheets)` : null,
		kinds.has("calendar") ? "their calendar" : null,
	].filter((part) => part !== null);
	say(ctx, `Restore ${owner.name} <${flags.user}> from the snapshot ${snapshotId} (${manifest.finished_at}).`);
	say(ctx, `This replaces ${parts.join(", ")}.`);
	say(ctx, "Each change after the snapshot is lost. Shares and calendar access go back to the state of the snapshot.");
	if (kinds.has("drive")) {
		say(ctx, "A file that moved into their drive after the snapshot is lost. The safety snapshot keeps it.");
	}
	say(ctx, "Their Chat messages and their account stay as they are now.");
	for (const object of objects.filter((entry) => entry.consistent === false)) {
		ctx.io.err(
			`asterra: warning: the ${object.kind} ${object.id} kept changing during its backup, so some of its rows can be missing.\n`,
		);
	}
	if (!flags.yes && !ctx.prompt.interactive) {
		throw new Refusal("A restore replaces data. Without a terminal, give --yes.");
	}
	if (!flags.yes && !(await ctx.prompt.confirm("Replace the data now?", false))) {
		throw new Refusal("Nothing changed.");
	}

	const instance = await api.instance();
	if (instance.encryption_key_id !== manifest.instance.encryption_key_id) {
		ctx.io.err(
			"asterra: warning: the ENCRYPTION_KEY of the instance is not the key of the snapshot. Sealed settings in the restored data do not open.\n",
		);
	}

	const release = repo.lock(ctx.now());
	try {
		// Each file is checked before the restore changes anything, so a damaged backup changes nothing.
		for (const object of objects) await repo.checkFile(object.file, object.sha256);
		const index = await repo.readJsonLines<BlobEntry>(manifest.blob_index.file, manifest.blob_index.sha256);
		const prefixes = [...new Set(objects.flatMap((object) => object.blob_prefixes))];
		const present = await presentBlobs((input) => api.listBlobs(input), prefixes);
		const missing = index.filter(
			(blob) => prefixes.some((prefix) => blob.key.startsWith(prefix)) && !present.has(blob.key),
		);
		for (const blob of missing) {
			const size = await repo.checkFile(blob.file, blob.sha256);
			if (size !== blob.size) throw new Refusal(`The backup file ${blob.file} does not have its size.`);
		}

		if (flags.safetyBackup !== false) {
			const safety = await writeSnapshot(ctx, api, repo, {
				principalId: owner.id,
				reason: "pre-restore",
				cliVersion,
			});
			say(ctx, `Wrote the safety snapshot ${safety.manifest.snapshot_id}. Restore it to undo this restore.`);
		}

		let restored = 0;
		let uploaded = 0;
		for (const object of objects) {
			// The blobs of an object go up after its start and before its rows, so no restored row points to a blob
			// that the instance does not have. A doc that the restored drive does not hold gets no blob.
			const blobs = missing.filter((blob) => object.blob_prefixes.some((prefix) => blob.key.startsWith(prefix)));
			const result = await restoreObject(api, repo, snapshotId, object, owner.id, async () => {
				for (const blob of blobs) {
					// The instance checks the drive of a blob of a doc or a sheet.
					const drive = blob.key.startsWith("document/") ? { drive_id: owner.id } : {};
					await uploadBlob(
						(input) => api.writeBlob({ ...input, ...drive }),
						(key, size, sha256) => hasBlob(api, key, size, sha256),
						repo,
						blob,
					);
				}
				uploaded += blobs.length;
			});
			if (result === "skipped") {
				say(
					ctx,
					`Skipped the doc or sheet ${object.id}: the restored drive does not hold it, or it moved to a different drive.`,
				);
				continue;
			}
			restored += 1;
			if (result.orphanRows > 0) {
				ctx.io.err(
					`asterra: warning: the ${object.kind} ${object.id} had ${result.orphanRows} rows that point to rows that the snapshot does not have. The restore dropped them.\n`,
				);
			}
		}
		say(ctx, `Restored ${restored} objects and ${uploaded} blobs of ${flags.user} from the snapshot ${snapshotId}.`);
	} finally {
		release();
	}
}

async function restoreObject(
	api: InstanceApi,
	repo: Repo,
	snapshotId: string,
	object: ManifestObject,
	ownerId: string,
	uploadBlobs: () => Promise<void>,
): Promise<{ orphanRows: number } | "skipped"> {
	const records = repo.readJsonLinesStream<BackupRecord>(object.file, object.sha256);
	const header = (await records.next()).value as (BackupRecord & { schema_version?: number }) | undefined;
	const ddl = (await records.next()).value as (BackupRecord & { items?: DdlItem[] }) | undefined;
	if (header?.t !== "header" || ddl?.t !== "ddl" || !Array.isArray(ddl.items)) {
		await records.return(undefined);
		throw new Refusal(`The backup file ${object.file} is not an export of an object.`);
	}
	const target = { kind: object.kind, id: object.id };
	const drive = object.kind === "document" ? { drive_id: ownerId } : {};
	let restoreId: string;
	try {
		repo.requireLock();
		restoreId = (
			await api.restoreBegin({
				...target,
				snapshot_id: snapshotId,
				schema_version: header.schema_version ?? 0,
				ddl: ddl.items,
				...drive,
			})
		).restore_id;
	} catch (error) {
		await records.return(undefined);
		// A doc that the restored drive does not hold (it moved to a shared drive) stays as it is.
		if (object.kind === "document" && error instanceof ApiRefusal && error.code === "not_found") return "skipped";
		throw error;
	}
	try {
		await uploadBlobs();
	} catch (error) {
		await records.return(undefined);
		throw error;
	}
	let seq = 0;
	for await (const batch of batches(records)) {
		seq += 1;
		repo.requireLock();
		await api.restoreRows({ restore_id: restoreId, ...target, seq, records: batch });
	}
	repo.requireLock();
	const commit = await api.restoreCommit({ restore_id: restoreId, ...target, ...drive });
	return { orphanRows: commit.orphan_rows ?? 0 };
}

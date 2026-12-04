// `asterra restore --user <address>`: puts the mail, the drive (with its docs and sheets) and the calendar of one
// person or agent back from a snapshot. It replaces what the instance has now. Before it, the CLI writes a safety
// snapshot of that principal into the same repository, so a restore can be undone with a second restore.
import type { BackupRecord, DdlItem, InstanceApi, Kind } from "../backup/api.ts";
import { type BlobEntry, type ManifestObject, Repo, sha256 } from "../backup/repo.ts";
import { type Context, say } from "../context.ts";
import { ApiRefusal, Refusal } from "../errors.ts";
import { type BackupFlags, instanceApiOf, passphraseOf, repoDirOf, writeSnapshot } from "./backup.ts";

/** The order of a restore: a document needs the restored drive, which names it. */
const ORDER: readonly Kind[] = ["mailbox", "drive", "document", "calendar"];

/** The most bytes of JSON in one `restore_rows` call, and the most records. */
const BATCH_BYTES = 2 * 1024 * 1024;
const BATCH_RECORDS = 5000;

/** The largest part of a blob in one call. Each part but the last must have at least 5 MiB. */
const BLOB_PART_BYTES = 8 * 1024 * 1024;

/**
 * Splits the records of an object into batches of at most `BATCH_BYTES` (a row larger than that goes alone). A
 * `rows` record with many rows becomes more records of the same table.
 */
export function batches(records: readonly BackupRecord[]): BackupRecord[][] {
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
	for (const record of records) {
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
	if (current.length > 0) out.push(current);
	return out;
}

async function uploadBlob(api: InstanceApi, key: string, bytes: Buffer, driveId: string): Promise<void> {
	// The instance checks the drive of a blob of a doc or a sheet.
	const drive = key.startsWith("document/") ? { drive_id: driveId } : {};
	if (bytes.length <= BLOB_PART_BYTES) {
		await api.writeBlob({ key, content_base64: bytes.toString("base64"), ...drive });
		return;
	}
	const parts: { part_number: number; etag: string }[] = [];
	let uploadId: string | undefined;
	const count = Math.ceil(bytes.length / BLOB_PART_BYTES);
	for (let index = 0; index < count; index++) {
		const last = index === count - 1;
		const result = await api.writeBlob({
			key,
			content_base64: bytes.subarray(index * BLOB_PART_BYTES, (index + 1) * BLOB_PART_BYTES).toString("base64"),
			...drive,
			part_number: index + 1,
			...(uploadId ? { upload_id: uploadId } : {}),
			...(last ? { complete: parts } : {}),
		});
		uploadId = result.upload_id ?? undefined;
		if (!last) {
			if (result.etag === null || uploadId === undefined)
				throw new Refusal(`The instance did not take a part of ${key}.`);
			parts.push({ part_number: index + 1, etag: result.etag });
		}
	}
}

/** The keys of the blobs that the instance has under each prefix. */
async function presentBlobs(api: InstanceApi, prefixes: readonly string[]): Promise<Set<string>> {
	const keys = new Set<string>();
	for (const prefix of prefixes) {
		let cursor: string | undefined;
		do {
			const page = await api.listBlobs({ prefix, ...(cursor ? { cursor } : {}) });
			for (const blob of page.blobs) keys.add(blob.key);
			cursor = page.next_cursor ?? undefined;
		} while (cursor);
	}
	return keys;
}

export async function restore(ctx: Context, flags: BackupFlags, cliVersion: string): Promise<void> {
	if (flags.user === undefined) throw new Refusal("restore needs --user <address>: the person or agent to restore.");
	const api = instanceApiOf(ctx, flags);
	const { repo } = await Repo.open(repoDirOf(ctx, flags), passphraseOf(ctx, flags), { create: false, now: ctx.now() });
	// Without --snapshot, the newest instance snapshot: a second try after a failed restore uses the same snapshot.
	const snapshotId = await repo.pickSnapshot(flags.snapshot, { instanceOnly: true });
	const manifest = await repo.readManifest(snapshotId);
	const wanted = flags.user.trim().toLowerCase();
	const owner = manifest.owners.find((entry) => entry.addresses.some((address) => address.toLowerCase() === wanted));
	if (!owner) throw new Refusal(`The snapshot ${snapshotId} has no person or agent with the address ${flags.user}.`);
	const objects = manifest.objects
		.filter(
			(object) =>
				(object.owner_id === owner.id && ORDER.includes(object.kind) && object.kind !== "document") ||
				(object.kind === "document" && object.parent === `drive:${owner.id}`),
		)
		.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
	if (objects.length === 0) throw new Refusal(`The snapshot ${snapshotId} has no data of ${flags.user}.`);

	const documents = objects.filter((object) => object.kind === "document").length;
	say(ctx, `Restore ${owner.name} <${flags.user}> from the snapshot ${snapshotId} (${manifest.finished_at}).`);
	say(ctx, `This replaces their mail, their drive (with ${documents} docs and sheets) and their calendar.`);
	say(ctx, "Each change after the snapshot is lost. Shares and calendar access go back to the state of the snapshot.");
	say(ctx, "Their Chat messages and their account stay as they are now.");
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
		if (flags.safetyBackup !== false) {
			const safety = await writeSnapshot(ctx, api, repo, {
				principalId: owner.id,
				reason: "pre-restore",
				cliVersion,
			});
			say(ctx, `Wrote the safety snapshot ${safety.manifest.snapshot_id}. Restore it to undo this restore.`);
		}

		// The blobs go first, so no restored row points to a blob that the instance does not have.
		const prefixes = [...new Set(objects.flatMap((object) => object.blob_prefixes))];
		const index = await repo.readJsonLines<BlobEntry>(manifest.blob_index.file, manifest.blob_index.sha256);
		const present = await presentBlobs(api, prefixes);
		const missing = index.filter(
			(blob) => prefixes.some((prefix) => blob.key.startsWith(prefix)) && !present.has(blob.key),
		);
		// Each blob is checked before the first upload, so a damaged file changes nothing on the instance.
		const readBlob = async (blob: BlobEntry) => {
			const stored = await repo.read(blob.file);
			if (sha256(stored) !== blob.sha256) {
				throw new Refusal(`The backup file ${blob.file} changed after the backup: its SHA-256 does not match.`);
			}
			const bytes = repo.unpack(stored, false, blob.file);
			if (bytes.length !== blob.size) throw new Refusal(`The backup file ${blob.file} does not have its size.`);
			return bytes;
		};
		for (const blob of missing) await readBlob(blob);
		for (const blob of missing) await uploadBlob(api, blob.key, await readBlob(blob), owner.id);

		let restored = 0;
		for (const object of objects) {
			const result = await restoreObject(api, repo, snapshotId, object, owner.id);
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
		say(
			ctx,
			`Restored ${restored} objects and ${missing.length} blobs of ${flags.user} from the snapshot ${snapshotId}.`,
		);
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
): Promise<{ orphanRows: number } | "skipped"> {
	const records = await repo.readJsonLines<BackupRecord>(object.file, object.sha256);
	const header = records[0] as BackupRecord & { schema_version?: number };
	const ddl = records[1] as BackupRecord & { items?: DdlItem[] };
	if (header.t !== "header" || ddl.t !== "ddl" || !Array.isArray(ddl.items)) {
		throw new Refusal(`The backup file ${object.file} is not an export of an object.`);
	}
	const target = { kind: object.kind, id: object.id };
	let restoreId: string;
	try {
		restoreId = (
			await api.restoreBegin({
				...target,
				snapshot_id: snapshotId,
				schema_version: header.schema_version ?? 0,
				ddl: ddl.items,
				...(object.kind === "document" ? { drive_id: ownerId } : {}),
			})
		).restore_id;
	} catch (error) {
		// A doc that the restored drive does not hold (it moved to a shared drive) stays as it is.
		if (object.kind === "document" && error instanceof ApiRefusal && error.code === "not_found") return "skipped";
		throw error;
	}
	let seq = 0;
	for (const batch of batches(records)) {
		seq += 1;
		await api.restoreRows({ restore_id: restoreId, ...target, seq, records: batch });
	}
	const commit = await api.restoreCommit({ restore_id: restoreId, ...target });
	return { orphanRows: commit.orphan_rows ?? 0 };
}

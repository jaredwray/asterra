import {
	BACKUP_FORMAT,
	BACKUP_LIMITS,
	type BackupKind,
	type RebuildStatus,
	USER_RESTORE_KINDS,
} from "@asterra/contracts";
import {
	auditOk,
	type CallContext,
	type PrincipalStateRow,
	principalStateRow,
	recordServiceChange,
	undeleteDeletedPrincipal,
} from "../identity/index.ts";
import {
	type BackupRecord,
	BackupRefusal,
	type BackupRpcRefusal,
	base64ToBytes,
	bytesToBase64,
	ENCRYPTION_KEY_MIN_LENGTH,
	type ExportInput,
	type ExportPage,
	exportDirectoryPage,
	type HandlerMap,
	hmacSha256,
	newId,
	OperationError,
	type RestoreResult,
	type RestoreStep,
} from "../platform/index.ts";
import { DIRECTORY_BACKUP_TABLES } from "./directory-tables.ts";
import {
	decodeListCursor,
	EXCLUDED_CLASSES,
	encodeListCursor,
	isBackupBlobKey,
	KINDS,
	restoreTargetOfBlobKey,
	STAGES,
} from "./registry.ts";

type BackupOperation =
	| "backups.get_instance"
	| "backups.list_objects"
	| "backups.export_object"
	| "backups.list_blobs"
	| "backups.read_blob"
	| "backups.restore_begin"
	| "backups.restore_rows"
	| "backups.restore_commit"
	| "backups.write_blob"
	| "backups.undelete_principal";

/**
 * Only the owner of the organization copies or replaces its data. Not an admin: a backup holds the mail and the
 * password hashes of each person, the owner too. Never an agent or a service account: the contracts list only
 * people as callers, and only the owner can give the backup scopes to a token. Only through an API token of the
 * owner: no page of the web app calls these operations, so a stolen browser session cannot copy all the mail.
 */
function requireOwner(call: CallContext): void {
	if (call.caller.kind !== "human" || call.caller.principal.org_role !== "owner") {
		throw new OperationError("forbidden", "Only the owner of the organization can back up or restore its data.");
	}
	if (call.caller.credential !== "api_key") {
		throw new OperationError(
			"forbidden",
			"A backup operation needs an API token of the owner with the backup scopes. A browser session cannot call it.",
		);
	}
}

/** The content type of a restored blob: the type that the product gives to a blob with that prefix. */
export function contentTypeOf(key: string): string {
	if (key.startsWith("mail/raw/")) return "message/rfc822";
	if (key.startsWith("mail/drafts/")) return "application/json";
	return "application/octet-stream";
}

interface BackupStub {
	backupExport(input: ExportInput): Promise<ExportPage | BackupRpcRefusal>;
}

interface RestoreStub {
	backupRestore(step: RestoreStep): Promise<RestoreResult | BackupRpcRefusal>;
}

function exportStub(env: Env, kind: Exclude<BackupKind, "directory">, id: string): BackupStub {
	switch (kind) {
		case "mailbox":
			return env.MAILBOX.get(env.MAILBOX.idFromName(id)) as unknown as BackupStub;
		case "drive":
			return env.DRIVE_SPACE.get(env.DRIVE_SPACE.idFromName(id)) as unknown as BackupStub;
		case "document":
			return env.DOCUMENT.get(env.DOCUMENT.idFromName(id)) as unknown as BackupStub;
		case "calendar":
			return env.CALENDAR.get(env.CALENDAR.idFromName(id)) as unknown as BackupStub;
		case "principal":
			return env.PRINCIPAL.get(env.PRINCIPAL.idFromName(id)) as unknown as BackupStub;
		case "chat_room":
			return env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(id)) as unknown as BackupStub;
	}
}

/**
 * The Durable Object of a restore. The operations restore only the kinds of `USER_RESTORE_KINDS`, and check the kind
 * before this call. The rebuild of an instance (`rebuild.ts`) restores each kind.
 */
export function restoreStub(env: Env, kind: BackupKind, id: string): RestoreStub {
	if (kind === "directory") throw new OperationError("invalid", "The directory is not a Durable Object.");
	return exportStub(env, kind, id) as unknown as RestoreStub;
}

export function unwrap<T extends object>(result: T | BackupRpcRefusal): T {
	if ("error" in result) throw new OperationError(result.error.code, result.error.message);
	return result;
}

async function principalRow(env: Env, id: string) {
	return await principalStateRow(env.DIRECTORY, id);
}

async function exists(env: Env, query: string, id: string): Promise<boolean> {
	return (await env.DIRECTORY.prepare(query).bind(id).first()) !== null;
}

/** Throws `not_found` unless the object is in the directory. A document is checked by its id only. */
async function requireObject(env: Env, kind: BackupKind, id: string): Promise<void> {
	let found: boolean;
	switch (kind) {
		case "directory":
			found = id === "directory";
			break;
		case "mailbox":
			found =
				(await principalRow(env, id)) !== null || (await exists(env, "SELECT 1 FROM team_mailboxes WHERE id = ?", id));
			break;
		case "drive":
			found =
				(await principalRow(env, id)) !== null || (await exists(env, "SELECT 1 FROM shared_drives WHERE id = ?", id));
			break;
		case "calendar":
		case "principal":
			found = (await principalRow(env, id)) !== null;
			break;
		case "document":
			found = id.startsWith("itm_");
			break;
		case "chat_room":
			found = await exists(env, "SELECT 1 FROM chat_rooms WHERE id = ?", id);
			break;
	}
	if (!found) throw new OperationError("not_found", `No ${kind} has the id ${id}.`);
}

/**
 * Throws unless a restore can put this object back: a mailbox, a drive or a calendar of a person or an agent that
 * is not deleted, or a doc or sheet of the drive of such a principal. A team mailbox, a shared drive, a room and the
 * directory have no restore yet.
 */
async function requireRestorable(env: Env, kind: BackupKind, id: string, driveId: string | undefined): Promise<void> {
	if (!USER_RESTORE_KINDS.includes(kind)) {
		throw new OperationError("invalid", `No operation restores an object of the kind ${kind} yet.`);
	}
	const principalId = kind === "document" ? driveId : id;
	if (principalId === undefined) {
		throw new OperationError("invalid", "The restore of a document needs drive_id: the drive that holds it.");
	}
	const principal = await principalRow(env, principalId);
	if (!principal) {
		throw new OperationError("invalid", `${principalId} is not a person or an agent. Only their data can be restored.`);
	}
	if (principal.deleted_at !== null) {
		throw new OperationError(
			"conflict",
			`${principalId} is deleted. Bring it back first: backups.undelete_principal, or asterra undelete.`,
		);
	}
	if (kind === "document") {
		const drive = env.DRIVE_SPACE.get(env.DRIVE_SPACE.idFromName(principalId));
		if (!(await drive.backupHasDocument(id))) {
			throw new OperationError(
				"not_found",
				`The drive ${principalId} has no doc or sheet ${id}, or the item moved to a different drive. Restore the drive before its documents.`,
			);
		}
	}
}

/** The objects of one principal: its mailbox, its drive, its calendar and its Chat state. */
function principalObjects(id: string) {
	return (["mailbox", "drive", "calendar", "principal"] as const).map((kind) => ({
		kind,
		id,
		owner_id: id,
		parent: null,
		has_children: kind === "drive",
		blob_prefixes: KINDS[kind].blobPrefixes(id),
	}));
}

type ListedObject =
	| ReturnType<typeof principalObjects>[number]
	| {
			kind: BackupKind;
			id: string;
			owner_id: string | null;
			parent: string | null;
			has_children: boolean;
			blob_prefixes: string[];
	  };

async function ownersOf(env: Env, ids: readonly string[]) {
	if (ids.length === 0) return [];
	const json = JSON.stringify(ids);
	const [principals, addresses] = await Promise.all([
		env.DIRECTORY.prepare(
			"SELECT id, kind, display_name, deleted_at, erased_at FROM principals WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id",
		)
			.bind(json)
			.all<Pick<PrincipalStateRow, "id" | "kind" | "display_name" | "deleted_at" | "erased_at">>(),
		env.DIRECTORY.prepare(
			"SELECT address, principal_id FROM addresses WHERE principal_id IN (SELECT value FROM json_each(?)) ORDER BY address",
		)
			.bind(json)
			.all<{ address: string; principal_id: string }>(),
	]);
	return principals.results.map((row) => ({
		id: row.id,
		kind: row.kind,
		name: row.display_name,
		addresses: addresses.results.filter((entry) => entry.principal_id === row.id).map((entry) => entry.address),
		deleted: row.deleted_at !== null,
		erased: row.erased_at !== null,
	}));
}

const PRINCIPALS_PER_PAGE = BACKUP_LIMITS.objectsPerPage / 4;

async function listTopObjects(env: Env, cursor: string | undefined, principalId: string | undefined) {
	if (principalId !== undefined) {
		if (!(await principalRow(env, principalId))) throw new OperationError("not_found", "No principal has that id.");
		return { objects: principalObjects(principalId), next: null };
	}
	let [stage, after] = cursor === undefined ? [0, ""] : (decodeListCursor(cursor) ?? [-1, ""]);
	if (stage < 0 || stage >= STAGES.length)
		throw new OperationError("invalid", "The cursor is not a cursor of this list.");
	const objects: ListedObject[] = [];
	while (stage < STAGES.length) {
		const name = STAGES[stage];
		if (name === "directory") {
			objects.push({
				kind: "directory",
				id: "directory",
				owner_id: null,
				parent: null,
				has_children: false,
				blob_prefixes: KINDS.directory.blobPrefixes("directory"),
			});
		} else {
			const limit = name === "principals" ? PRINCIPALS_PER_PAGE : BACKUP_LIMITS.objectsPerPage;
			const table = name === "principals" ? "principals" : name;
			const ids = (
				await env.DIRECTORY.prepare(`SELECT id FROM ${table} WHERE id > ? ORDER BY id LIMIT ?`)
					.bind(after, limit)
					.all<{ id: string }>()
			).results.map((row) => row.id);
			for (const id of ids) {
				if (name === "principals") objects.push(...principalObjects(id));
				else {
					const kind = name === "team_mailboxes" ? "mailbox" : name === "shared_drives" ? "drive" : "chat_room";
					objects.push({
						kind,
						id,
						owner_id: null,
						parent: null,
						has_children: kind === "drive",
						blob_prefixes: KINDS[kind].blobPrefixes(id),
					});
				}
			}
			if (ids.length === limit) return { objects, next: encodeListCursor(stage, ids.at(-1) as string) };
		}
		stage += 1;
		after = "";
		// One page holds at most one stage after the first, so a page stays small.
		if (objects.length >= BACKUP_LIMITS.objectsPerPage / 2 && stage < STAGES.length) {
			return { objects, next: encodeListCursor(stage, "") };
		}
	}
	return { objects, next: null };
}

async function listDocuments(env: Env, parent: string, cursor: string | undefined) {
	const driveId = parent.slice("drive:".length);
	const owner = await principalRow(env, driveId);
	if (!owner && !(await exists(env, "SELECT 1 FROM shared_drives WHERE id = ?", driveId))) {
		throw new OperationError("not_found", "No drive has that id.");
	}
	const after = cursor === undefined ? "" : decodeListCursor(cursor)?.[1];
	if (after === undefined) throw new OperationError("invalid", "The cursor is not a cursor of this list.");
	const limit = BACKUP_LIMITS.objectsPerPage;
	const ids = await env.DRIVE_SPACE.get(env.DRIVE_SPACE.idFromName(driveId)).backupDocuments(after, limit);
	const objects: ListedObject[] = ids.map((id) => ({
		kind: "document",
		id,
		owner_id: owner ? owner.id : null,
		parent,
		has_children: false,
		blob_prefixes: KINDS.document.blobPrefixes(id),
	}));
	return { objects, next: ids.length === limit ? encodeListCursor(0, ids.at(-1) as string) : null };
}

/** An id of ENCRYPTION_KEY that does not show the key: a backup and an instance with the same id use the same key. */
export async function encryptionKeyId(env: Env): Promise<string | null> {
	const key = (env as { ENCRYPTION_KEY?: string }).ENCRYPTION_KEY;
	if (typeof key !== "string" || key.length < ENCRYPTION_KEY_MIN_LENGTH) return null;
	const mac = await hmacSha256(new TextEncoder().encode(key), "asterra-backup-key-id-v1");
	return [...mac.subarray(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function decodeChunk(content: string): Uint8Array {
	let bytes: Uint8Array;
	try {
		bytes = base64ToBytes(content);
	} catch {
		throw new OperationError("invalid", "content_base64 is not base64.");
	}
	if (bytes.byteLength > BACKUP_LIMITS.blobChunkBytes) {
		throw new OperationError("invalid", `A part can have at most ${BACKUP_LIMITS.blobChunkBytes} bytes.`);
	}
	return bytes;
}

export function requireBlobKey(key: string, whole: "prefix" | "key"): void {
	if (!isBackupBlobKey(key, whole)) {
		throw new OperationError("invalid", `No object of a backup owns the blob ${whole} ${key.slice(0, 200)}.`);
	}
}

/** The answer of `backups.get_instance`: what a backup of this instance holds, and what a restore needs. */
export async function describeInstance(env: Env): Promise<Omit<RebuildStatus, "directory" | "rebuild">> {
	const migrations = await env.DIRECTORY.prepare("SELECT name FROM d1_migrations ORDER BY id").all<{ name: string }>();
	return {
		format_version: BACKUP_FORMAT,
		d1_migrations: migrations.results.map((row) => row.name),
		encryption_key_id: await encryptionKeyId(env),
		kinds: (Object.keys(KINDS) as BackupKind[]).map((kind) => ({ kind, restore: KINDS[kind].restore })),
		excluded: Object.entries(EXCLUDED_CLASSES).map(([name, reason]) => ({ name, reason })),
	};
}

export interface BlobWrite {
	key: string;
	content_base64: string;
	upload_id?: string | undefined;
	part_number?: number | undefined;
	complete?: { part_number: number; etag: string }[] | undefined;
}

/**
 * Writes one blob, or one part of a large blob, to R2. The caller checks who can write the key. A blob of one part
 * goes in one call. A larger blob is a multipart upload: part 1 starts it, and the call with `complete` ends it.
 */
export async function writeBlob(env: Env, input: BlobWrite) {
	const bytes = decodeChunk(input.content_base64);
	const blobs = env.BLOBS;
	if (input.part_number === undefined) {
		if (input.upload_id !== undefined || input.complete !== undefined) {
			throw new OperationError("invalid", "upload_id and complete need part_number.");
		}
		const object = await blobs.put(input.key, bytes, { httpMetadata: { contentType: contentTypeOf(input.key) } });
		return { key: input.key, size: bytes.byteLength, upload_id: null, etag: object?.etag ?? null };
	}
	let upload: R2MultipartUpload;
	if (input.upload_id === undefined) {
		if (input.part_number !== 1) throw new OperationError("invalid", "The first part of an upload has part_number 1.");
		upload = await blobs.createMultipartUpload(input.key, {
			httpMetadata: { contentType: contentTypeOf(input.key) },
		});
	} else {
		upload = blobs.resumeMultipartUpload(input.key, input.upload_id);
	}
	let etag: string | null = null;
	try {
		if (bytes.byteLength > 0) etag = (await upload.uploadPart(input.part_number, bytes)).etag;
		if (input.complete !== undefined) {
			const parts = input.complete.map((part) => ({ partNumber: part.part_number, etag: part.etag }));
			if (etag !== null && !parts.some((part) => part.partNumber === input.part_number)) {
				parts.push({ partNumber: input.part_number, etag });
			}
			const object = await upload.complete(parts.sort((a, b) => a.partNumber - b.partNumber));
			return { key: input.key, size: object.size, upload_id: upload.uploadId, etag: object.etag };
		}
	} catch (error) {
		if (error instanceof OperationError) throw error;
		throw new OperationError(
			"conflict",
			`R2 refused the part: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return { key: input.key, size: bytes.byteLength, upload_id: upload.uploadId, etag };
}

export const backupHandlers: Pick<HandlerMap<CallContext>, BackupOperation> = {
	async "backups.get_instance"(call) {
		requireOwner(call);
		auditOk(call, "backups.get_instance", "instance");
		return await describeInstance(call.env);
	},

	async "backups.list_objects"(call, input) {
		requireOwner(call);
		const page =
			input.parent !== undefined
				? await listDocuments(call.env, input.parent, input.cursor)
				: await listTopObjects(call.env, input.cursor, input.principal_id);
		const ownerIds = [...new Set(page.objects.map((object) => object.owner_id).filter((id) => id !== null))];
		return { objects: page.objects, owners: await ownersOf(call.env, ownerIds), next_cursor: page.next };
	},

	async "backups.export_object"(call, input) {
		requireOwner(call);
		await requireObject(call.env, input.kind, input.id);
		const request = { cursor: input.cursor ?? null, maxBytes: input.max_bytes, allowChanges: input.allow_changes };
		let page: ExportPage;
		if (input.kind === "directory") {
			// Without allow_changes, the pages come from one snapshot of the directory (`exportDirectoryPage`).
			page = await exportDirectoryPage(call.env.DIRECTORY, DIRECTORY_BACKUP_TABLES, {
				...request,
				now: new Date(),
				idempotencyKey: input.idempotency_key ?? null,
			}).catch((error: unknown) => {
				if (error instanceof BackupRefusal) throw new OperationError(error.code, error.message);
				throw error;
			});
		} else {
			page = unwrap(await exportStub(call.env, input.kind, input.id).backupExport(request));
		}
		// The first page of each export goes into the audit log, so a copy of the data leaves a trace.
		if (input.cursor === undefined) auditOk(call, "backups.export_object", `${input.kind}:${input.id}`);
		const records: (BackupRecord | (BackupRecord & { kind: BackupKind; id: string }))[] = page.records.map((record) =>
			record.t === "header" ? { ...record, kind: input.kind, id: input.id } : record,
		);
		return { records, next_cursor: page.nextCursor, untrusted: true as const };
	},

	async "backups.list_blobs"(call, input) {
		requireOwner(call);
		requireBlobKey(input.prefix, "prefix");
		// The first page of each prefix goes into the audit log, so a copy of the blobs leaves a trace.
		if (input.cursor === undefined) auditOk(call, "backups.list_blobs", input.prefix.slice(0, 200));
		const listed = await call.env.BLOBS.list({
			prefix: input.prefix,
			limit: BACKUP_LIMITS.blobsPerPage,
			...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
		});
		return {
			blobs: listed.objects.map((object) => ({ key: object.key, size: object.size, etag: object.etag })),
			next_cursor: listed.truncated ? listed.cursor : null,
		};
	},

	async "backups.read_blob"(call, input) {
		requireOwner(call);
		requireBlobKey(input.key, "key");
		const head = await call.env.BLOBS.head(input.key);
		if (!head) throw new OperationError("not_found", "No blob has that key.");
		const changed = () => new OperationError("conflict", "The blob changed. Read it again from the start.");
		if (input.etag !== undefined && head.etag !== input.etag) throw changed();
		if (input.offset > head.size) throw new OperationError("invalid", `The blob has only ${head.size} bytes.`);
		const length = Math.min(input.length, head.size - input.offset);
		let bytes = new Uint8Array(0);
		if (length > 0) {
			// The read must be of the version that `head` saw, so the size and the etag of the answer fit its bytes.
			const object = await call.env.BLOBS.get(input.key, {
				range: { offset: input.offset, length },
				onlyIf: { etagMatches: head.etag },
			});
			if (!object) throw new OperationError("not_found", "No blob has that key.");
			if (!("body" in object)) throw changed();
			bytes = new Uint8Array(await object.arrayBuffer());
		}
		return {
			key: input.key,
			size: head.size,
			etag: head.etag,
			offset: input.offset,
			content_base64: bytesToBase64(bytes),
			untrusted: true as const,
		};
	},

	async "backups.restore_begin"(call, input) {
		requireOwner(call);
		await requireRestorable(call.env, input.kind, input.id, input.drive_id);
		const restoreId = newId("rst");
		unwrap(
			await restoreStub(call.env, input.kind, input.id).backupRestore({
				op: "begin",
				restoreId,
				schemaVersion: input.schema_version,
				ddl: input.ddl,
			}),
		);
		auditOk(call, "backups.restore_begin", `${input.kind}:${input.id}@${input.snapshot_id}`);
		return { restore_id: restoreId };
	},

	async "backups.restore_rows"(call, input) {
		requireOwner(call);
		if (!USER_RESTORE_KINDS.includes(input.kind)) {
			throw new OperationError("invalid", `No operation restores an object of the kind ${input.kind} yet.`);
		}
		const result = unwrap(
			await restoreStub(call.env, input.kind, input.id).backupRestore({
				op: "rows",
				restoreId: input.restore_id,
				seq: input.seq,
				records: input.records,
			}),
		);
		return { accepted_seq: result.op === "rows" ? result.acceptedSeq : input.seq };
	},

	async "backups.restore_commit"(call, input) {
		requireOwner(call);
		// The person or agent can be deleted, or the doc can move, after the start of the restore.
		await requireRestorable(call.env, input.kind, input.id, input.drive_id);
		const result = unwrap(
			await restoreStub(call.env, input.kind, input.id).backupRestore({ op: "commit", restoreId: input.restore_id }),
		);
		if (result.op !== "commit") throw new OperationError("internal", "The restore did not commit.");
		auditOk(call, "backups.restore_commit", `${input.kind}:${input.id}`);
		return {
			tables: result.tables,
			orphan_rows: result.orphanRows,
			schema_version: result.schemaVersion,
			already_committed: result.alreadyCommitted,
		};
	},

	async "backups.write_blob"(call, input) {
		requireOwner(call);
		requireBlobKey(input.key, "key");
		const target = restoreTargetOfBlobKey(input.key);
		if (!target) throw new OperationError("invalid", "A restore writes only blobs of a mailbox, a drive or a doc.");
		// The CLI writes the blobs of a doc after the restore of its drive, so the drive names the doc.
		await requireRestorable(call.env, target.kind, target.id, input.drive_id);
		if (input.part_number === undefined || input.part_number === 1) {
			auditOk(call, "backups.write_blob", input.key.slice(0, 200));
		}
		return await writeBlob(call.env, input);
	},

	async "backups.undelete_principal"(call, input) {
		requireOwner(call);
		const result = await undeleteDeletedPrincipal(call, input);
		if (result.undeleted) {
			// The caller chooses the addresses, and mail to them arrives at once: the audit line names them.
			auditOk(call, "backups.undelete_principal", `${input.principal_id}:${result.addresses.join(",")}`);
			recordServiceChange(call, { id: input.principal_id, service: result.service }, "backups.undelete_principal");
		}
		return { principal_id: input.principal_id, undeleted: result.undeleted };
	},
};

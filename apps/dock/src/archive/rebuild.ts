import {
	BACKUP_LIMITS,
	RebuildBeginInput,
	type RebuildBeginResult,
	RebuildBlobInput,
	type RebuildBlobList,
	RebuildCommitInput,
	type RebuildCommitResult,
	RebuildRowsInput,
	type RebuildStatus,
} from "@asterra/contracts";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { authorizeSetup } from "../identity/index.ts";
import {
	audit,
	BackupRefusal,
	beginDirectoryRestore,
	commitDirectoryRestore,
	type DirectoryRestoreRules,
	directoryRebuildState,
	directoryRestoreRows,
	log,
	MAX_REQUEST_BYTES,
	newId,
	OperationError,
	type RequestIdVariables,
	readBodyText,
} from "../platform/index.ts";
import {
	DIRECTORY_BACKUP_TABLES,
	DIRECTORY_COMPARED_TABLES,
	DIRECTORY_RESTORE_ORDER,
	directoryEmptyGuard,
	directoryIsEmpty,
	directoryRebuildStatements,
} from "./directory-tables.ts";
import { describeInstance, encryptionKeyId, requireBlobKey, restoreStub, unwrap, writeBlob } from "./handlers.ts";

// The rebuild of a lost instance (`asterra restore --instance`). An operator installs the same release on a new
// Cloudflare account, sets SETUP_TOKEN and the old ENCRYPTION_KEY, and does not run setup. The CLI then puts back
// each object of a snapshot through these routes, and commits the directory last: that commit makes the instance
// live. The routes are not operations, because no principal exists yet. They need the setup token, and they work
// only while the directory has no account. A request from a browser (with an Origin header) is refused.

type RebuildApp = Hono<{ Bindings: Env; Variables: RequestIdVariables }>;
type RebuildContext = Context<{ Bindings: Env; Variables: RequestIdVariables }>;

const RULES: DirectoryRestoreRules = {
	tables: DIRECTORY_BACKUP_TABLES,
	order: DIRECTORY_RESTORE_ORDER,
	emptyGuard: directoryEmptyGuard,
	isEmpty: directoryIsEmpty,
	compared: DIRECTORY_COMPARED_TABLES,
};

const NO_STORE = { "cache-control": "no-store" };

function auditRebuild(c: RebuildContext, op: string, target: string, result: "ok" | "denied", code?: string): void {
	audit({
		op,
		actor: "operator",
		actorKind: "operator",
		credential: "setup_token",
		target: target.slice(0, 200),
		result,
		requestId: c.var.requestId,
		...(code !== undefined ? { code } : {}),
	});
}

/** Checks the setup token. A browser cannot call a rebuild route: the CLI sends no Origin header. */
function authorize(c: RebuildContext, op: string): void {
	try {
		if (c.req.raw.headers.has("origin")) {
			throw new OperationError("forbidden", "Run the rebuild with `asterra restore --instance`, not from a browser.");
		}
		authorizeSetup(c.req.raw, c.env);
	} catch (error) {
		if (error instanceof OperationError) auditRebuild(c, op, "instance", "denied", error.code);
		throw error;
	}
}

async function isEmpty(env: Env): Promise<boolean> {
	return (await env.DIRECTORY.prepare("SELECT 1 FROM principals LIMIT 1").first()) === null;
}

/** Throws `conflict` unless the directory has no account and no reset of setup is under way. */
async function requireEmpty(env: Env): Promise<void> {
	if (!(await isEmpty(env))) {
		throw new OperationError("conflict", "The directory has accounts. A rebuild works only on a new, empty instance.");
	}
	const lock = await env.DIRECTORY.prepare("SELECT token, expires_at FROM setup_lock WHERE id = 1").first<{
		token: string | null;
		expires_at: number;
	}>();
	// A lock after its time is the lock of a reset that stopped (`directoryIsEmpty`).
	if (lock?.token && lock.expires_at > Date.now()) {
		throw new OperationError("conflict", "A reset of setup is under way. Wait for it to end.");
	}
}

async function jsonBody<T>(c: RebuildContext, schema: z.ZodType<T>): Promise<T> {
	const text = await readBodyText(c.req.raw, MAX_REQUEST_BYTES);
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new OperationError("invalid", "The body must be JSON.");
	}
	const parsed = schema.safeParse(value);
	if (!parsed.success) throw new OperationError("invalid", z.prettifyError(parsed.error));
	return parsed.data;
}

/** Runs a step of the D1 restore and gives its refusal the code of the route. */
async function directoryStep<T>(step: () => Promise<T>): Promise<T> {
	try {
		return await step();
	} catch (error) {
		if (error instanceof BackupRefusal) throw new OperationError(error.code, error.message);
		throw error;
	}
}

function requireDirectoryId(kind: string, id: string): void {
	if (kind === "directory" && id !== "directory")
		throw new OperationError("invalid", "The directory has the id directory.");
}

/** A doc or sheet comes back after its drive, so the restored drive must name it. */
async function requireDocument(env: Env, id: string, driveId: string | undefined): Promise<void> {
	if (driveId === undefined) {
		throw new OperationError("invalid", "The rebuild of a document needs drive_id: the drive that holds it.");
	}
	const drive = env.DRIVE_SPACE.get(env.DRIVE_SPACE.idFromName(driveId));
	if (!(await drive.backupHasDocument(id))) {
		throw new OperationError(
			"not_found",
			`The drive ${driveId} has no doc or sheet ${id}. Rebuild the drive before its documents.`,
		);
	}
}

export function mountRebuildRoutes(app: RebuildApp): void {
	app.get("/auth/setup/rebuild", async (c) => {
		authorize(c, "auth.rebuild_status");
		const state = await directoryRebuildState(c.env.DIRECTORY);
		const result: RebuildStatus = {
			...(await describeInstance(c.env)),
			directory: (await isEmpty(c.env)) ? "empty" : "has_accounts",
			rebuild:
				state === null ? null : { snapshot_id: state.snapshotId, state: state.state, committed_at: state.committedAt },
		};
		return c.json(result, 200, NO_STORE);
	});

	app.post("/auth/setup/rebuild/objects", async (c) => {
		authorize(c, "auth.rebuild_begin");
		const input = await jsonBody(c, RebuildBeginInput);
		requireDirectoryId(input.kind, input.id);
		await requireEmpty(c.env);
		const restoreId = newId("rst");
		let result: RebuildBeginResult;
		if (input.kind === "directory") {
			if (input.d1_migrations === undefined) {
				throw new OperationError("invalid", "The rebuild of the directory needs d1_migrations.");
			}
			const migrations = input.d1_migrations;
			await directoryStep(() =>
				beginDirectoryRestore(c.env.DIRECTORY, RULES, {
					restoreId,
					snapshotId: input.snapshot_id,
					ddl: input.ddl,
					migrations,
				}),
			);
			result = { restore_id: restoreId, already_restored: false };
		} else {
			// The directory starts first and names the snapshot. Each object must come from the same snapshot.
			const directory = await directoryRebuildState(c.env.DIRECTORY);
			if (directory?.snapshotId !== input.snapshot_id) {
				throw new OperationError(
					"conflict",
					`Start the rebuild of the directory from the snapshot ${input.snapshot_id} before its objects.`,
				);
			}
			if (input.kind === "document") await requireDocument(c.env, input.id, input.drive_id);
			const begun = unwrap(
				await restoreStub(c.env, input.kind, input.id).backupRestore({
					op: "begin",
					restoreId,
					schemaVersion: input.schema_version,
					ddl: input.ddl,
					source: input.source,
					hold: input.snapshot_id,
				}),
			);
			result = { restore_id: restoreId, already_restored: begun.op === "begin" && begun.alreadyRestored };
		}
		if (!result.already_restored)
			auditRebuild(c, "auth.rebuild_begin", `${input.kind}:${input.id}@${input.snapshot_id}`, "ok");
		return c.json(result, 200, NO_STORE);
	});

	app.post("/auth/setup/rebuild/objects/:restore_id/rows", async (c) => {
		authorize(c, "auth.rebuild_rows");
		const input = await jsonBody(c, RebuildRowsInput);
		requireDirectoryId(input.kind, input.id);
		await requireEmpty(c.env);
		const restoreId = c.req.param("restore_id");
		let accepted: number;
		if (input.kind === "directory") {
			accepted = (
				await directoryStep(() =>
					directoryRestoreRows(c.env.DIRECTORY, RULES, { restoreId, seq: input.seq, records: input.records }),
				)
			).acceptedSeq;
		} else {
			const result = unwrap(
				await restoreStub(c.env, input.kind, input.id).backupRestore({
					op: "rows",
					restoreId,
					seq: input.seq,
					records: input.records,
				}),
			);
			accepted = result.op === "rows" ? result.acceptedSeq : input.seq;
		}
		return c.json({ accepted_seq: accepted }, 200, NO_STORE);
	});

	app.post("/auth/setup/rebuild/objects/:restore_id/commit", async (c) => {
		authorize(c, "auth.rebuild_commit");
		const input = await jsonBody(c, RebuildCommitInput);
		requireDirectoryId(input.kind, input.id);
		const restoreId = c.req.param("restore_id");
		let result: RebuildCommitResult;
		if (input.kind === "directory") {
			const lost = input.lost_sealed_secrets === true;
			const keyId = await encryptionKeyId(c.env);
			if (!lost && (input.encryption_key_id ?? null) !== keyId) {
				throw new OperationError(
					"conflict",
					"This instance has a different ENCRYPTION_KEY than the snapshot. Set the old key, or rebuild with --lost-encryption-key.",
				);
			}
			const now = new Date();
			const committed = await directoryStep(() =>
				commitDirectoryRestore(c.env.DIRECTORY, RULES, {
					restoreId,
					now,
					statements: directoryRebuildStatements(c.env.DIRECTORY, { now, lostSealedSecrets: lost }),
				}),
			);
			result = {
				tables: committed.tables,
				orphan_rows: committed.orphanRows,
				schema_version: 0,
				already_committed: committed.alreadyCommitted,
				revoked_tokens: committed.changes.revoked_tokens ?? 0,
				cleared_two_step: committed.changes.cleared_two_step ?? 0,
			};
			if (!committed.alreadyCommitted) {
				auditRebuild(c, "auth.rebuild_commit", "directory:directory", "ok");
				log("info", "instance rebuilt", {
					requestId: c.var.requestId,
					rows: Object.values(committed.tables).reduce((sum, rows) => sum + rows, 0),
					orphanRows: committed.orphanRows,
					revokedTokens: result.revoked_tokens,
					clearedTwoStep: result.cleared_two_step,
					lostSealedSecrets: lost,
				});
			}
		} else {
			// Each object commits before the directory, while the instance is not live.
			await requireEmpty(c.env);
			if (input.kind === "document") await requireDocument(c.env, input.id, input.drive_id);
			const committed = unwrap(
				await restoreStub(c.env, input.kind, input.id).backupRestore({ op: "commit", restoreId }),
			);
			if (committed.op !== "commit") throw new OperationError("internal", "The restore did not commit.");
			result = {
				tables: committed.tables,
				orphan_rows: committed.orphanRows,
				schema_version: committed.schemaVersion,
				already_committed: committed.alreadyCommitted,
				revoked_tokens: 0,
				cleared_two_step: 0,
			};
		}
		return c.json(result, 200, NO_STORE);
	});

	app.get("/auth/setup/rebuild/blobs", async (c) => {
		authorize(c, "auth.rebuild_blobs");
		await requireEmpty(c.env);
		const prefix = c.req.query("prefix") ?? "";
		const cursor = c.req.query("cursor");
		requireBlobKey(prefix, "prefix");
		const listed = await c.env.BLOBS.list({
			prefix,
			limit: BACKUP_LIMITS.blobsPerPage,
			...(cursor ? { cursor } : {}),
		});
		const result: RebuildBlobList = {
			blobs: listed.objects.map((object) => ({ key: object.key, size: object.size })),
			next_cursor: listed.truncated ? listed.cursor : null,
		};
		return c.json(result, 200, NO_STORE);
	});

	app.post("/auth/setup/rebuild/blobs", async (c) => {
		authorize(c, "auth.rebuild_blob");
		const input = await jsonBody(c, RebuildBlobInput);
		await requireEmpty(c.env);
		requireBlobKey(input.key, "key");
		if (input.part_number === undefined || input.part_number === 1)
			auditRebuild(c, "auth.rebuild_blob", input.key, "ok");
		return c.json(await writeBlob(c.env, input), 200, NO_STORE);
	});
}

import { durableObjectReader, type ExportInput, type ExportPage, exportPage, storedSchemaVersion } from "./export.ts";
import { clearHold, holdOf, type RestoreResult, type RestoreStep, restoreStep } from "./restore.ts";
import { type BackupRpcRefusal, type BackupTables, backupRpc } from "./tables.ts";

// The glue that each Durable Object class uses for its two backup methods. The class gives its tables, the schema
// version of its code and the work that it does after a restore.

/** A random id for each start of an object, so the change stamp of a restarted object never repeats. */
const instances = new WeakMap<SqlStorage, string>();

/**
 * The change stamp of a store: the id of this start of the object and `total_changes()`, the count of the rows that
 * the connection changed since the start. Each write of the object, also through `ctx.storage.put`, changes it.
 */
function changeStamp(sql: SqlStorage): string {
	let instance = instances.get(sql);
	if (instance === undefined) {
		instance = crypto.randomUUID();
		instances.set(sql, instance);
	}
	return `${instance}:${sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n}`;
}

/** One page of the export of a Durable Object. */
export async function exportDurableObject(
	sql: SqlStorage,
	tables: BackupTables,
	input: ExportInput,
): Promise<ExportPage | BackupRpcRefusal> {
	return await backupRpc(async () => {
		const db = durableObjectReader(sql);
		return await exportPage(db, tables, {
			...input,
			schemaVersion: await storedSchemaVersion(db),
			now: new Date(),
			stamp: changeStamp(sql),
		});
	});
}

/** The work of a class around the commit of a restore. */
export interface RestoreHooks {
	/**
	 * Runs in the transaction of the commit: the class brings the schema up to date and stops the work that the
	 * snapshot would do again, such as mail that waited to go out. If it throws, the commit rolls back.
	 */
	quiesce(): void;
	/**
	 * Runs after the commit, for work that cannot be in a transaction, such as an alarm. It runs again on a second
	 * commit (`alreadyCommitted`), so each hook must be safe to run again, and must not depend on state of `quiesce`.
	 */
	afterCommit?(result: { alreadyCommitted: boolean }): void | Promise<void>;
	/**
	 * The CREATE TRIGGER statements of the migrations of the class. A restore makes a trigger of the snapshot only
	 * when its statement is one of these, so a changed snapshot cannot add work to the object.
	 */
	triggers?: readonly string[];
}

/**
 * One step of the restore of a Durable Object. After a commit that changed the store, each WebSocket of the object
 * closes with code 1012, so each client opens it again and reads the new state.
 */
export async function restoreDurableObject(
	ctx: DurableObjectState,
	step: RestoreStep,
	currentSchema: number,
	hooks: RestoreHooks,
): Promise<RestoreResult | BackupRpcRefusal> {
	return await backupRpc(async () => {
		const result = restoreStep(ctx.storage, step, currentSchema, () => hooks.quiesce(), hooks.triggers);
		if (result.op !== "commit") return result;
		if (holdOf(ctx.storage.sql) !== null) {
			// A rebuild: the hook can reach the directory, which is not live yet. The alarm runs it later (`rebuildHold`).
			if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + HOLD_FIRST_MS);
		} else {
			// The hook runs again on a second commit: a commit can fail after its transaction, and the retry of the CLI
			// then gets `alreadyCommitted`. A hook that needs the work of `quiesce` reads it again from the store.
			await hooks.afterCommit?.({ alreadyCommitted: result.alreadyCommitted });
			// The commit of a live restore ends a hold (`restoreStep`), and its last wait goes with it.
			if (!result.alreadyCommitted) await ctx.storage.delete("__backup_hold_wait");
		}
		if (!result.alreadyCommitted) {
			for (const socket of ctx.getWebSockets()) {
				try {
					socket.close(1012, "Restored from a backup");
				} catch {
					// A socket that is closing already needs nothing.
				}
			}
		}
		return result;
	});
}

/** The first wait of an object under a hold, and the longest wait between two checks of the directory. */
const HOLD_FIRST_MS = 60_000;
const HOLD_MAX_MS = 15 * 60_000;

/**
 * The snapshot of the directory that the last rebuild made live, or null. The table is not there before a rebuild,
 * and a fresh start of setup drops it. Each other error goes up, so the alarm runs again.
 */
async function committedSnapshot(db: D1Database): Promise<string | null> {
	try {
		const row = await db
			.prepare("SELECT value FROM __backup_state WHERE key = 'committed_snapshot'")
			.first<{ value: string }>();
		return row?.value ? row.value : null;
	} catch (error) {
		if (String(error).includes("no such table")) return null;
		throw error;
	}
}

/**
 * The first step of the alarm of each class that a rebuild restores. Returns true when the alarm must stop here.
 *
 * A rebuild commits each object before the directory, and the directory goes live last. Until then, the work of an
 * alarm could read the directory, find no principal and take a wrong decision that it cannot undo. So the object
 * waits: it checks the directory again later, with a longer wait each time. When the directory of the same snapshot
 * is live, the work of the class after a restore runs (`afterCommit`), and then the hold ends. When a different
 * directory is live (somebody ran setup and did not finish the rebuild), the object stays as it is and does no work.
 *
 * The commit of the directory adds the principals and `committed_snapshot` in one batch. So the object reads the
 * principals first: when they are there, `committed_snapshot` is final.
 */
export async function rebuildHold(
	ctx: DurableObjectState,
	db: D1Database,
	afterCommit: (() => void | Promise<void>) | undefined,
): Promise<boolean> {
	const sql = ctx.storage.sql;
	const hold = holdOf(sql);
	if (hold === null) return false;
	const empty = (await db.prepare("SELECT 1 FROM principals LIMIT 1").first()) === null;
	if (!empty) {
		if ((await committedSnapshot(db)) === hold) {
			// The hook runs before the hold ends: when it fails, the retry of the alarm runs it again.
			await afterCommit?.();
			clearHold(sql, hold);
			await ctx.storage.delete("__backup_hold_wait");
			return false;
		}
		await ctx.storage.deleteAlarm();
		return true;
	}
	const waited = Number((await ctx.storage.get<number>("__backup_hold_wait")) ?? 0);
	const next = Math.min(HOLD_MAX_MS, waited === 0 ? HOLD_FIRST_MS : waited * 2);
	await ctx.storage.put("__backup_hold_wait", next);
	await ctx.storage.setAlarm(Date.now() + next);
	return true;
}

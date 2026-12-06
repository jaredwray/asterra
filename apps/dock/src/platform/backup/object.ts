import { durableObjectReader, type ExportInput, type ExportPage, exportPage, storedSchemaVersion } from "./export.ts";
import { type RestoreResult, type RestoreStep, restoreStep } from "./restore.ts";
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
		const result = restoreStep(ctx.storage, step, currentSchema, () => hooks.quiesce());
		if (result.op !== "commit") return result;
		// The hook runs again on a second commit: a commit can fail after its transaction, and the retry of the CLI
		// then gets `alreadyCommitted`. A hook that needs the work of `quiesce` reads it again from the store.
		await hooks.afterCommit?.({ alreadyCommitted: result.alreadyCommitted });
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

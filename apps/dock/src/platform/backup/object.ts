import { durableObjectReader, type ExportInput, type ExportPage, exportPage, storedSchemaVersion } from "./export.ts";
import { type RestoreResult, type RestoreStep, restoreStep, schemaVersionOf } from "./restore.ts";
import { type BackupRpcRefusal, type BackupTables, backupRpc } from "./tables.ts";

// The glue that each Durable Object class uses for its two backup methods. The class gives its tables, the schema
// version of its code and the work that it does after a restore.

/** One page of the export of a Durable Object. */
export async function exportDurableObject(
	sql: SqlStorage,
	tables: BackupTables,
	input: ExportInput,
): Promise<ExportPage | BackupRpcRefusal> {
	return await backupRpc(async () => {
		const db = durableObjectReader(sql);
		return await exportPage(db, tables, { ...input, schemaVersion: await storedSchemaVersion(db), now: new Date() });
	});
}

/**
 * One step of the restore of a Durable Object. After a commit that changed the store, `afterRestore` runs: the class
 * brings the schema up to date and stops work that the snapshot would do again, such as mail that waited to go out.
 * Then each WebSocket of the object closes with code 1012, so each client opens it again and reads the new state.
 */
export async function restoreDurableObject(
	ctx: DurableObjectState,
	step: RestoreStep,
	currentSchema: number,
	afterRestore: () => void | Promise<void>,
): Promise<RestoreResult | BackupRpcRefusal> {
	return await backupRpc(async () => {
		const result = restoreStep(ctx.storage, step, currentSchema);
		if (result.op === "commit" && !result.alreadyCommitted) {
			await afterRestore();
			result.schemaVersion = schemaVersionOf(ctx.storage.sql);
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

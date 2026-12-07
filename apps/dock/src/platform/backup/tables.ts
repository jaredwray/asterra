// The backup rule of each table of a store. Each Durable Object class and the D1 directory name every table
// that they have: `"copy"` puts its rows in a backup, and `{ skip }` leaves them out, with the reason. An export
// refuses a store with a table that has no rule, so a new table cannot be left out of the backups silently.

export type TableRule = "copy" | { skip: string };

export type BackupTables = Readonly<Record<string, TableRule>>;

/** The rule of an outbox: a restore must not send its work again. */
export const SKIP_OUTBOX: TableRule = { skip: "outbox: a restore must not send its work again" };

/** The rule of the idempotency keys of a store: they belong to requests from before the backup. */
export const SKIP_IDEMPOTENCY: TableRule = { skip: "idempotency keys of earlier requests" };

/** Thrown when a store has a table that its `BackupTables` does not name. */
export class BackupCoverageError extends Error {
	readonly tables: readonly string[];

	constructor(tables: readonly string[]) {
		super(`The backup rules do not name the table ${tables.join(", ")}. Add each table to its BackupTables.`);
		this.name = "BackupCoverageError";
		this.tables = tables;
	}
}

/** A refusal of a backup or restore step, with the error code of the operation. */
export class BackupRefusal extends Error {
	readonly code: "invalid" | "not_found" | "conflict";

	constructor(code: "invalid" | "not_found" | "conflict", message: string) {
		super(message);
		this.name = "BackupRefusal";
		this.code = code;
	}
}

/** The refusal that an RPC method of a Durable Object gives back. An error thrown over RPC loses its code. */
export type BackupRpcRefusal = { error: { code: "invalid" | "not_found" | "conflict"; message: string } };

/**
 * Runs `step` and gives a `BackupRefusal` back as a value, so that the code reaches the caller over RPC. Each other
 * error, also a `BackupCoverageError`, stays an error: it is a fault of Asterra, not of the request.
 */
export async function backupRpc<T>(step: () => T | Promise<T>): Promise<T | BackupRpcRefusal> {
	try {
		return await step();
	} catch (error) {
		if (error instanceof BackupRefusal) return { error: { code: error.code, message: error.message } };
		throw error;
	}
}

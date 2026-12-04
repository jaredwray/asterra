import { type BackupRecord, type DdlItem, decodeValue, isInternalName, isVirtual, quote } from "./export.ts";
import { BackupRefusal } from "./tables.ts";

// The restore of one Durable Object from the records of an export. It has three steps:
// 1. `begin` keeps the schema of the snapshot and drops the rows of an earlier restore that did not commit.
// 2. `rows` puts the rows into staging tables (`__restore_<table>`). Nothing that the object uses changes.
// 3. `commit` replaces the whole store in one transaction: it drops each table, makes the schema of the snapshot,
//    copies the staged rows, then makes the indexes and triggers. The class then runs its own migrations, so a
//    snapshot of an older release ends at the schema of this release.
// A step with a restore id that is not the current one is refused, and a second commit of the same id does nothing.

export type RestoreStep =
	| { op: "begin"; restoreId: string; schemaVersion: number; ddl: DdlItem[] }
	| { op: "rows"; restoreId: string; seq: number; records: unknown[] }
	| { op: "commit"; restoreId: string };

export type RestoreResult =
	| { op: "begin"; restoreId: string }
	| { op: "rows"; acceptedSeq: number }
	| { op: "commit"; tables: Record<string, number>; schemaVersion: number; alreadyCommitted: boolean };

const STATE = "__backup_state";
const STAGING = "__restore_";
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The statement prefix of each schema item type. A restore runs no other statement from the request. */
const CREATE: Record<DdlItem["type"], RegExp> = {
	table: /^\s*CREATE\s+(?:VIRTUAL\s+)?TABLE\s/i,
	index: /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s/i,
	trigger: /^\s*CREATE\s+TRIGGER\s/i,
	view: /^\s*CREATE\s+VIEW\s/i,
};

function ensureState(sql: SqlStorage): void {
	sql.exec(`CREATE TABLE IF NOT EXISTS ${STATE} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
}

function getState(sql: SqlStorage, key: string): string | null {
	return sql.exec<{ value: string }>(`SELECT value FROM ${STATE} WHERE key = ?`, key).toArray()[0]?.value ?? null;
}

function setState(sql: SqlStorage, key: string, value: string): void {
	sql.exec(
		`INSERT INTO ${STATE} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
		key,
		value,
	);
}

function stagingTables(sql: SqlStorage): string[] {
	return sql
		.exec<{ name: string }>(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '\\_\\_restore\\_%' ESCAPE '\\'",
		)
		.toArray()
		.map((row) => row.name);
}

function validateDdl(ddl: readonly DdlItem[]): void {
	for (const item of ddl) {
		if (!IDENTIFIER.test(item.name) || !IDENTIFIER.test(item.tbl_name) || isInternalName(item.name)) {
			throw new BackupRefusal("invalid", `The schema has an item with a name that a restore cannot use: ${item.name}.`);
		}
		if (!CREATE[item.type].test(item.sql)) {
			throw new BackupRefusal("invalid", `The schema item ${item.name} is not a CREATE ${item.type.toUpperCase()}.`);
		}
	}
}

/** Runs one step of a restore in the storage of a Durable Object. `currentSchema` is the schema version of the class. */
export function restoreStep(storage: DurableObjectStorage, step: RestoreStep, currentSchema: number): RestoreResult {
	const sql = storage.sql;
	ensureState(sql);
	switch (step.op) {
		case "begin": {
			if (step.schemaVersion > currentSchema) {
				throw new BackupRefusal(
					"conflict",
					`The snapshot has schema version ${step.schemaVersion}, and this release has ${currentSchema}. Upgrade Asterra, then restore.`,
				);
			}
			validateDdl(step.ddl);
			storage.transactionSync(() => {
				for (const name of stagingTables(sql)) sql.exec(`DROP TABLE ${quote(name)}`);
				setState(sql, "restore_id", step.restoreId);
				setState(sql, "ddl", JSON.stringify(step.ddl));
				setState(sql, "seq", "0");
				setState(sql, "sequence", "[]");
				setState(sql, "fts_config", "[]");
			});
			return { op: "begin", restoreId: step.restoreId };
		}
		case "rows":
			return storage.transactionSync(() => restoreRows(sql, step));
		case "commit": {
			if (getState(sql, "committed") === step.restoreId) {
				return {
					op: "commit",
					tables: JSON.parse(getState(sql, "counts") ?? "{}"),
					schemaVersion: schemaVersionOf(sql),
					alreadyCommitted: true,
				};
			}
			requireRestore(sql, step.restoreId);
			const tables = storage.transactionSync(() => commit(sql, step.restoreId));
			return { op: "commit", tables, schemaVersion: schemaVersionOf(sql), alreadyCommitted: false };
		}
	}
}

/** The schema version in the `meta` table of the store, or 0 when it has none. */
export function schemaVersionOf(sql: SqlStorage): number {
	const meta = sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray();
	if (meta.length === 0) return 0;
	return Number(
		sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").toArray()[0]?.value ?? 0,
	);
}

function requireRestore(sql: SqlStorage, restoreId: string): void {
	const current = getState(sql, "restore_id");
	if (current === null) throw new BackupRefusal("not_found", "No restore of this object has started.");
	if (current !== restoreId) {
		throw new BackupRefusal("conflict", "A newer restore of this object started. Start the restore again.");
	}
}

function restoreRows(sql: SqlStorage, step: Extract<RestoreStep, { op: "rows" }>): RestoreResult {
	if (getState(sql, "committed") === step.restoreId) return { op: "rows", acceptedSeq: step.seq };
	requireRestore(sql, step.restoreId);
	const seq = Number(getState(sql, "seq") ?? 0);
	if (step.seq <= seq) return { op: "rows", acceptedSeq: seq };
	if (step.seq !== seq + 1) {
		throw new BackupRefusal("conflict", `The next rows must have seq ${seq + 1}, not ${step.seq}.`);
	}
	const ddl = JSON.parse(getState(sql, "ddl") ?? "[]") as DdlItem[];
	const tables = new Set(ddl.filter((item) => item.type === "table").map((item) => item.name));
	for (const raw of step.records) {
		const record = raw as BackupRecord;
		if (typeof record !== "object" || record === null) throw new BackupRefusal("invalid", "A record is not an object.");
		if (record.t === "rows") stageRows(sql, tables, record);
		else if (record.t === "sequence") {
			const rows = record.rows.filter(([name]) => tables.has(name));
			const kept = JSON.parse(getState(sql, "sequence") ?? "[]") as [string, number][];
			setState(sql, "sequence", JSON.stringify([...kept, ...rows]));
		} else if (record.t === "fts_config") {
			if (!tables.has(record.table)) throw new BackupRefusal("invalid", `The schema has no table ${record.table}.`);
			const kept = JSON.parse(getState(sql, "fts_config") ?? "[]") as unknown[];
			setState(sql, "fts_config", JSON.stringify([...kept, record]));
		} else if (record.t !== "header" && record.t !== "ddl" && record.t !== "end") {
			throw new BackupRefusal("invalid", "A record has a type that a restore does not know.");
		}
	}
	setState(sql, "seq", String(step.seq));
	return { op: "rows", acceptedSeq: step.seq };
}

function stageRows(sql: SqlStorage, tables: ReadonlySet<string>, record: Extract<BackupRecord, { t: "rows" }>): void {
	if (!tables.has(record.table)) throw new BackupRefusal("invalid", `The schema has no table ${record.table}.`);
	if (!Array.isArray(record.columns) || record.columns.length === 0 || !Array.isArray(record.rows)) {
		throw new BackupRefusal("invalid", `The rows of ${record.table} have no columns.`);
	}
	for (const column of record.columns) {
		if (!IDENTIFIER.test(column)) throw new BackupRefusal("invalid", `The rows of ${record.table} have a bad column.`);
	}
	const staging = quote(`${STAGING}${record.table}`);
	const existing = sql
		.exec<{ name: string }>(`PRAGMA table_info(${staging})`)
		.toArray()
		.map((row) => row.name);
	if (existing.length === 0) {
		sql.exec(`CREATE TABLE ${staging} (${record.columns.map(quote).join(", ")})`);
	} else if (existing.join(",") !== record.columns.join(",")) {
		throw new BackupRefusal("invalid", `The rows of ${record.table} have columns that differ from its earlier rows.`);
	}
	const insert = `INSERT INTO ${staging} (${record.columns.map(quote).join(", ")}) VALUES (${record.columns.map(() => "?").join(", ")})`;
	for (const row of record.rows) {
		if (!Array.isArray(row) || row.length !== record.columns.length) {
			throw new BackupRefusal("invalid", `A row of ${record.table} does not match its columns.`);
		}
		sql.exec(insert, ...row.map(decodeValue));
	}
}

/** Replaces the store with the snapshot. Runs inside one transaction. Returns the rows of each table. */
function commit(sql: SqlStorage, restoreId: string): Record<string, number> {
	const ddl = JSON.parse(getState(sql, "ddl") ?? "[]") as DdlItem[];
	sql.exec("PRAGMA defer_foreign_keys = ON");
	const current = sql
		.exec<{ type: string; name: string; sql: string | null }>("SELECT type, name, sql FROM sqlite_master")
		.toArray()
		.filter((row) => !isInternalName(row.name));
	for (const type of ["trigger", "view"]) {
		for (const row of current.filter((item) => item.type === type)) {
			sql.exec(`DROP ${type.toUpperCase()} IF EXISTS ${quote(row.name)}`);
		}
	}
	// A virtual table drops its shadow tables, so the virtual tables go first.
	const tables = current.filter((row) => row.type === "table");
	for (const row of tables.filter((item) => item.sql !== null && isVirtual(item.sql))) {
		sql.exec(`DROP TABLE IF EXISTS ${quote(row.name)}`);
	}
	for (const row of tables) sql.exec(`DROP TABLE IF EXISTS ${quote(row.name)}`);

	for (const item of ddl.filter((entry) => entry.type === "table")) sql.exec(item.sql);
	const staged = new Set(stagingTables(sql));
	const counts: Record<string, number> = {};
	for (const item of ddl.filter((entry) => entry.type === "table")) {
		const staging = `${STAGING}${item.name}`;
		if (!staged.has(staging)) continue;
		const columns = sql
			.exec<{ name: string }>(`PRAGMA table_info(${quote(staging)})`)
			.toArray()
			.map((row) => row.name);
		const target = columns.map((column) => (column === "__rowid" ? "rowid" : quote(column)));
		sql.exec(
			`INSERT INTO ${quote(item.name)} (${target.join(", ")}) SELECT ${columns.map(quote).join(", ")} FROM ${quote(staging)}`,
		);
		counts[item.name] = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${quote(item.name)}`).one().n;
	}
	const sequence = JSON.parse(getState(sql, "sequence") ?? "[]") as [string, number][];
	if (sequence.length > 0) {
		for (const [name, seq] of sequence) {
			sql.exec("DELETE FROM sqlite_sequence WHERE name = ?", name);
			sql.exec("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", name, seq);
		}
	}
	const config = JSON.parse(getState(sql, "fts_config") ?? "[]") as Extract<BackupRecord, { t: "fts_config" }>[];
	for (const record of config) {
		for (const [key, value] of record.rows) {
			sql.exec(
				`INSERT INTO ${quote(record.table)} (${quote(record.table)}, rank) VALUES (?, ?)`,
				key,
				decodeValue(value),
			);
		}
	}
	for (const type of ["index", "view", "trigger"] as const) {
		for (const item of ddl.filter((entry) => entry.type === type)) sql.exec(item.sql);
	}
	for (const name of staged) sql.exec(`DROP TABLE ${quote(name)}`);
	setState(sql, "committed", restoreId);
	setState(sql, "counts", JSON.stringify(counts));
	setState(sql, "ddl", "[]");
	return counts;
}

import { type BackupRecord, type DdlItem, decodeValue, isInternalName, isVirtual, quote } from "./export.ts";
import { BackupRefusal } from "./tables.ts";

// The restore of one Durable Object from the records of an export. It has three steps:
// 1. `begin` keeps the schema of the snapshot and drops the rows of an earlier restore that did not commit.
// 2. `rows` puts the rows into staging tables (`__restore_<table>`). Nothing that the object uses changes.
// 3. `commit` replaces the whole store in one transaction: it drops each table, makes the schema of the snapshot,
//    copies the staged rows, drops the rows that point to a row that is not there, then makes the indexes. In the
//    same transaction the class runs its own migrations, so a snapshot of an older release ends at the schema of
//    this release, and stops the work of the snapshot (`quiesce`). If one part fails, nothing changes.
// A step with a restore id that is not the current one is refused, and a second commit of the same id does nothing.
//
// The rebuild of an instance gives two more values at `begin`. `source` names the snapshot and the file of the
// object: a later `begin` with the source of the last commit changes nothing, so a cut rebuild resumes. `hold` keeps
// the work of the alarm of the object until the directory of the rebuild is live (`object.ts`, `rebuildHold`).

export type RestoreStep =
	| { op: "begin"; restoreId: string; schemaVersion: number; ddl: DdlItem[]; source?: string; hold?: string }
	| { op: "rows"; restoreId: string; seq: number; records: unknown[] }
	| { op: "commit"; restoreId: string };

export type RestoreResult =
	| { op: "begin"; restoreId: string; alreadyRestored: boolean }
	| { op: "rows"; acceptedSeq: number }
	| {
			op: "commit";
			tables: Record<string, number>;
			orphanRows: number;
			schemaVersion: number;
			alreadyCommitted: boolean;
	  };

const STATE = "__backup_state";
const STAGING = "__restore_";
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The start of the statement of each schema item type that a restore makes, up to the name of the item. A restore runs
 * no other statement from the request. A trigger or a view of a changed snapshot could do work in the object (for
 * example, put mail back into an outbox), so a restore refuses a view, and a trigger that the class does not make
 * itself (`allowedTriggers`).
 */
const CREATE: Partial<Record<DdlItem["type"], RegExp>> = {
	table: /^\s*CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([A-Za-z_][A-Za-z0-9_]*)["`\]]?[\s(]/i,
	index: /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([A-Za-z_][A-Za-z0-9_]*)["`\]]?\s/i,
	trigger: /^\s*CREATE\s+TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([A-Za-z_][A-Za-z0-9_]*)["`\]]?\s/i,
};

/** A statement with each run of white space as one space, to compare a trigger of a snapshot with a statement. */
function normalized(sql: string): string {
	return sql.replace(/\s+/g, " ").trim().replace(/;$/, "").trim();
}

/** The only virtual tables of the classes are FTS5 tables. */
const VIRTUAL = /^\s*CREATE\s+VIRTUAL\s+TABLE\s/i;
const FTS5 =
	/^\s*CREATE\s+VIRTUAL\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?[A-Za-z_][A-Za-z0-9_]*["`\]]?\s+USING\s+fts5\s*\(/i;

/** The name of the staging table of a table during a restore. The rows of the snapshot wait there until the commit. */
export function stagingName(table: string): string {
	return `${STAGING}${table}`;
}

function hasState(sql: SqlStorage): boolean {
	return sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", STATE).toArray().length > 0;
}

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

/** The snapshot that holds the alarm work of the object, or null. */
export function holdOf(sql: SqlStorage): string | null {
	if (!hasState(sql)) return null;
	const hold = getState(sql, "hold");
	return hold ? hold : null;
}

/**
 * True when the step is a step of the rebuild of an instance. A rebuild always gives `source` at `begin`, and the
 * state keeps it for the later steps of that restore. A restore in a live instance gives no source. A hold alone does
 * not tell: a hold can stay after a rebuild that a different directory replaced.
 */
export function isRebuildStep(sql: SqlStorage, step: RestoreStep): boolean {
	if (step.op === "begin") return step.source !== undefined && step.source !== "";
	return hasState(sql) && (getState(sql, "source") ?? "") !== "";
}

/** Ends the hold of an object, when it is still the hold of this snapshot. */
export function clearHold(sql: SqlStorage, snapshot: string): void {
	if (holdOf(sql) === snapshot) setState(sql, "hold", "");
}

function stagingTables(sql: SqlStorage): string[] {
	return sql
		.exec<{ name: string }>(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '\\_\\_restore\\_%' ESCAPE '\\'",
		)
		.toArray()
		.map((row) => row.name);
}

function validateDdl(ddl: readonly DdlItem[], allowedTriggers: readonly string[]): void {
	const triggers = new Set(allowedTriggers.map(normalized));
	for (const item of ddl) {
		if (!IDENTIFIER.test(item.name) || !IDENTIFIER.test(item.tbl_name) || isInternalName(item.name)) {
			throw new BackupRefusal("invalid", `The schema has an item with a name that a restore cannot use: ${item.name}.`);
		}
		const pattern = CREATE[item.type];
		if (!pattern) {
			throw new BackupRefusal(
				"invalid",
				`The schema item ${item.name} is a ${item.type}. A restore makes no ${item.type}.`,
			);
		}
		const match = pattern.exec(item.sql);
		if (!match) {
			throw new BackupRefusal("invalid", `The schema item ${item.name} is not a CREATE ${item.type.toUpperCase()}.`);
		}
		if (match[1]?.toLowerCase() !== item.name.toLowerCase()) {
			throw new BackupRefusal("invalid", `The statement of the schema item ${item.name} makes a different item.`);
		}
		if (VIRTUAL.test(item.sql) && !FTS5.test(item.sql)) {
			throw new BackupRefusal("invalid", `The schema item ${item.name} is a virtual table that is not FTS5.`);
		}
		if (item.type === "trigger") {
			if (!triggers.has(normalized(item.sql))) {
				throw new BackupRefusal(
					"invalid",
					`The schema item ${item.name} is a trigger that this release does not make.`,
				);
			}
			continue;
		}
		if (/;\s*\S/.test(item.sql)) {
			throw new BackupRefusal("invalid", `The schema item ${item.name} has more than one statement.`);
		}
	}
}

/**
 * Runs one step of a restore in the storage of a Durable Object. `currentSchema` is the schema version of the class.
 * `quiesce` runs in the transaction of the commit, after the copy of the rows.
 */
export function restoreStep(
	storage: DurableObjectStorage,
	step: RestoreStep,
	currentSchema: number,
	quiesce: () => void = () => {},
	allowedTriggers: readonly string[] = [],
): RestoreResult {
	const sql = storage.sql;
	// Only `begin` makes the state table. A later step on an object with no restore changes nothing in it.
	if (step.op === "begin") ensureState(sql);
	else if (!hasState(sql)) {
		throw new BackupRefusal("not_found", "No restore of this object has started.");
	}
	switch (step.op) {
		case "begin": {
			if (step.schemaVersion > currentSchema) {
				throw new BackupRefusal(
					"conflict",
					`The snapshot has schema version ${step.schemaVersion}, and this release has ${currentSchema}. Upgrade Asterra, then restore.`,
				);
			}
			if (step.source !== undefined && step.source !== "" && getState(sql, "committed_source") === step.source) {
				return { op: "begin", restoreId: step.restoreId, alreadyRestored: true };
			}
			validateDdl(step.ddl, allowedTriggers);
			storage.transactionSync(() => {
				for (const name of stagingTables(sql)) sql.exec(`DROP TABLE ${quote(name)}`);
				setState(sql, "restore_id", step.restoreId);
				setState(sql, "ddl", JSON.stringify(step.ddl));
				setState(sql, "seq", "0");
				setState(sql, "sequence", "[]");
				setState(sql, "fts_config", "[]");
				setState(sql, "end", "");
				setState(sql, "source", step.source ?? "");
				// The hold starts now: the old state of the object must not do work for a directory that is not there.
				if (step.hold !== undefined) setState(sql, "hold", step.hold);
			});
			return { op: "begin", restoreId: step.restoreId, alreadyRestored: false };
		}
		case "rows":
			return storage.transactionSync(() => restoreRows(sql, step));
		case "commit": {
			if (getState(sql, "committed") === step.restoreId) {
				return {
					op: "commit",
					tables: JSON.parse(getState(sql, "counts") ?? "{}"),
					orphanRows: Number(getState(sql, "orphan_rows") ?? 0),
					schemaVersion: schemaVersionOf(sql),
					alreadyCommitted: true,
				};
			}
			requireRestore(sql, step.restoreId);
			const { tables, orphanRows } = storage.transactionSync(() => {
				const result = commit(sql, step.restoreId);
				// A restore in a live instance replaces the state that a hold kept from work: the hold ends.
				if ((getState(sql, "source") ?? "") === "") setState(sql, "hold", "");
				quiesce();
				return result;
			});
			return { op: "commit", tables, orphanRows, schemaVersion: schemaVersionOf(sql), alreadyCommitted: false };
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
		} else if (record.t === "end") {
			if (typeof record.tables !== "object" || record.tables === null) {
				throw new BackupRefusal("invalid", "The end record has no counts.");
			}
			setState(sql, "end", JSON.stringify(record.tables));
		} else if (record.t !== "header" && record.t !== "ddl") {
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

/** The rows in a staging table, or 0 when the table has none. */
function stagedCount(sql: SqlStorage, staged: ReadonlySet<string>, table: string): number {
	const staging = `${STAGING}${table}`;
	if (!staged.has(staging)) return 0;
	return sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${quote(staging)}`).one().n;
}

/**
 * Deletes each row that points to a row that is not there, and returns the count. A snapshot is not a point in
 * time: a thread can go away between two pages of its mailbox. A deleted row can leave a new orphan, so the check
 * runs again until it finds none.
 */
function dropOrphans(sql: SqlStorage): number {
	let dropped = 0;
	for (let pass = 0; pass < 10; pass++) {
		const orphans = sql
			.exec<{ table: string; rowid: number | null }>("PRAGMA foreign_key_check")
			.toArray()
			.filter((row) => !isInternalName(row.table));
		if (orphans.length === 0) return dropped;
		for (const orphan of orphans) {
			if (orphan.rowid === null) {
				throw new BackupRefusal("conflict", `A row of ${orphan.table} points to a row that is not in the snapshot.`);
			}
			sql.exec(`DELETE FROM ${quote(orphan.table)} WHERE rowid = ?`, orphan.rowid);
			dropped += 1;
		}
	}
	throw new BackupRefusal("conflict", "The snapshot has rows that point to rows that are not in the snapshot.");
}

/** Replaces the store with the snapshot. Runs inside one transaction. Returns the rows of each table. */
function commit(sql: SqlStorage, restoreId: string): { tables: Record<string, number>; orphanRows: number } {
	const ddl = JSON.parse(getState(sql, "ddl") ?? "[]") as DdlItem[];
	const end = getState(sql, "end");
	if (!end) throw new BackupRefusal("invalid", "The restore has no end record. Send all the records of the object.");
	const expected = JSON.parse(end) as Record<string, number>;
	const before = new Set(stagingTables(sql));
	for (const [table, count] of Object.entries(expected)) {
		const staged = stagedCount(sql, before, table);
		if (staged !== count) {
			throw new BackupRefusal("invalid", `The restore has ${staged} rows of ${table}, and the snapshot has ${count}.`);
		}
	}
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

	for (const item of ddl.filter((entry) => entry.type === "table")) {
		sql.exec(item.sql);
		requireItem(sql, item);
	}
	// The options of an FTS5 table come before its rows: FTS5 refuses `secure-delete` after a write in the same
	// transaction.
	const config = JSON.parse(getState(sql, "fts_config") ?? "[]") as Extract<BackupRecord, { t: "fts_config" }>[];
	for (const record of config) {
		for (const [key, value] of record.rows) {
			// The runtime binds each number as a REAL, and FTS5 takes an option such as `secure-delete` only as an INTEGER.
			const decoded = decodeValue(value);
			const slot = typeof decoded === "number" && Number.isInteger(decoded) ? "CAST(? AS INTEGER)" : "?";
			sql.exec(`INSERT INTO ${quote(record.table)} (${quote(record.table)}, rank) VALUES (?, ${slot})`, key, decoded);
		}
	}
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
		// The pages of the staging table are free at once, so the copy of the next table can use them.
		sql.exec(`DROP TABLE ${quote(staging)}`);
	}
	const orphanRows = dropOrphans(sql);
	for (const item of ddl.filter((entry) => entry.type === "table")) {
		if (!staged.has(`${STAGING}${item.name}`)) continue;
		counts[item.name] = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${quote(item.name)}`).one().n;
	}
	const sequence = JSON.parse(getState(sql, "sequence") ?? "[]") as [string, number][];
	if (sequence.length > 0) {
		for (const [name, seq] of sequence) {
			sql.exec("DELETE FROM sqlite_sequence WHERE name = ?", name);
			sql.exec("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", name, seq);
		}
	}
	for (const item of ddl.filter((entry) => entry.type === "index")) {
		sql.exec(item.sql);
		requireItem(sql, item);
	}
	// The triggers come after the copy of the rows: a trigger that counts rows must not count them a second time.
	for (const item of ddl.filter((entry) => entry.type === "trigger")) {
		sql.exec(item.sql);
		requireItem(sql, item);
	}
	// A staging table that the schema of the snapshot does not name.
	for (const name of stagingTables(sql)) sql.exec(`DROP TABLE ${quote(name)}`);
	setState(sql, "committed", restoreId);
	setState(sql, "committed_source", getState(sql, "source") ?? "");
	setState(sql, "counts", JSON.stringify(counts));
	setState(sql, "orphan_rows", String(orphanRows));
	setState(sql, "ddl", "[]");
	setState(sql, "end", "");
	return { tables: counts, orphanRows };
}

/** Throws unless the statement of a schema item made that item. */
function requireItem(sql: SqlStorage, item: DdlItem): void {
	const found = sql.exec("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?", item.type, item.name).toArray();
	if (found.length === 0) {
		throw new BackupRefusal("invalid", `The statement of the schema item ${item.name} did not make it.`);
	}
}

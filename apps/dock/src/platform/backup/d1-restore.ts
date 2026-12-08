import { type BackupRecord, type DdlItem, isInternalName, quote } from "./export.ts";
import { BackupRefusal, type BackupTables } from "./tables.ts";

// The restore of the D1 directory for the rebuild of an instance. It has the same three steps as the restore of a
// Durable Object (`restore.ts`), but D1 has no transaction across calls, so each step is one batch:
// 1. `begin` checks that the directory is empty and has the same migrations as the snapshot. It drops the rows of an
//    earlier rebuild that did not commit. It never runs a statement of the snapshot: the schema of this release stays.
// 2. `rows` puts the rows into staging tables (`__restore_<table>`). Nothing that the instance uses changes.
// 3. `commit` drops each staged row that points to a row that is not in the snapshot. Then one batch deletes the rows
//    of each copied table, copies the staged rows and runs the statements of the caller. This batch makes the
//    instance live: if one part fails, nothing changes.
// The first statements of each batch are guards. One fails, and the batch rolls back, when a newer restore started or
// when the directory has a principal (somebody ran setup during the rebuild).

const STATE = "__backup_state";
const STAGING = "__restore_";
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The JSON of the rows in one bound value. D1 takes a value of about 2 MB, so this leaves a wide margin. */
const ROWS_JSON_BYTES = 400 * 1024;

export interface DirectoryRestoreRules {
	/** The backup rule of each table of the directory. */
	tables: BackupTables;
	/** Each copied table, parents first. A commit inserts in this order and deletes in the reverse order. */
	order: readonly string[];
	/**
	 * A statement that fails while the directory has an account. Each batch of the restore starts with it, so the batch
	 * rolls back. It is a statement and not SQL text, so no text of a caller goes into a query of the restore.
	 */
	emptyGuard(db: D1Database): D1PreparedStatement;
	/** True while the directory has no account. */
	isEmpty(db: D1Database): Promise<boolean>;
	/** The tables that the snapshot and the target compare and that a restore does not stage. */
	compared: readonly string[];
}

export interface DirectoryRebuildState {
	snapshotId: string;
	state: "staging" | "committed";
	committedAt: string | null;
}

/** A statement that the commit runs in its batch, after the copy of the rows. Its changes come back by name. */
export interface CommitStatement {
	name: string;
	statement: D1PreparedStatement;
}

export interface DirectoryCommitResult {
	tables: Record<string, number>;
	orphanRows: number;
	alreadyCommitted: boolean;
	changes: Record<string, number>;
}

async function stateTableExists(db: D1Database): Promise<boolean> {
	const row = await db
		.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
		.bind(STATE)
		.first();
	return row !== null;
}

async function readState(db: D1Database): Promise<Map<string, string>> {
	if (!(await stateTableExists(db))) return new Map();
	const { results } = await db.prepare(`SELECT key, value FROM ${STATE}`).all<{ key: string; value: string }>();
	return new Map(results.map((row) => [row.key, row.value]));
}

function setState(db: D1Database, key: string, value: string): D1PreparedStatement {
	return db
		.prepare(`INSERT INTO ${STATE} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`)
		.bind(key, value);
}

/**
 * The first statements of a batch: the empty guard of the caller, then a check of the restore. The value is NOT NULL,
 * so a false condition fails the statement and the whole batch rolls back. `seq` is the sequence number that the
 * state must have, or null for no check.
 */
function guard(
	db: D1Database,
	rules: DirectoryRestoreRules,
	restoreId: string,
	seq: number | null,
): D1PreparedStatement[] {
	const check =
		seq === null
			? db
					.prepare(
						`INSERT INTO ${STATE} (key, value) VALUES ('guard', CASE WHEN (SELECT value FROM ${STATE} WHERE key = 'restore_id') = ?1 THEN ?1 END) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
					)
					.bind(restoreId)
			: db
					.prepare(
						`INSERT INTO ${STATE} (key, value) VALUES ('guard', CASE WHEN (SELECT value FROM ${STATE} WHERE key = 'restore_id') = ?1 AND (SELECT value FROM ${STATE} WHERE key = 'seq') = ?2 THEN ?1 END) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
					)
					.bind(restoreId, String(seq));
	return [rules.emptyGuard(db), check];
}

/** Runs a batch that starts with the guards. A failed guard becomes the refusal that tells why. */
async function guarded(
	db: D1Database,
	rules: DirectoryRestoreRules,
	restoreId: string,
	seq: number | null,
	statements: D1PreparedStatement[],
): Promise<D1Result[]> {
	try {
		return await db.batch(statements);
	} catch (error) {
		if (!(await rules.isEmpty(db))) throw new BackupRefusal("conflict", NOT_EMPTY);
		const state = await readState(db);
		if (state.get("restore_id") !== restoreId) {
			throw new BackupRefusal("conflict", "A newer rebuild of the directory started. Start the rebuild again.");
		}
		if (seq !== null && state.get("seq") !== String(seq)) {
			throw new BackupRefusal("conflict", "A different call sent the same records. Send the next records.");
		}
		throw error;
	}
}

const NOT_EMPTY =
	"The directory has accounts, or a reset of setup is under way. A rebuild works only on an empty directory.";

async function stagingTables(db: D1Database): Promise<string[]> {
	const { results } = await db
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '\\_\\_restore\\_%' ESCAPE '\\'")
		.all<{ name: string }>();
	return results.map((row) => row.name);
}

async function columnsOf(db: D1Database, table: string): Promise<string[]> {
	const { results } = await db.prepare(`PRAGMA table_info(${quote(table)})`).all<{ name: string }>();
	return results.map((row) => row.name);
}

/** The state of the last rebuild of the directory, or null when no rebuild started. */
export async function directoryRebuildState(db: D1Database): Promise<DirectoryRebuildState | null> {
	const state = await readState(db);
	const snapshotId = state.get("snapshot_id");
	if (!snapshotId) return null;
	const committed = state.get("committed_snapshot") === snapshotId;
	return {
		snapshotId,
		state: committed ? "committed" : "staging",
		committedAt: committed ? (state.get("committed_at") ?? null) : null,
	};
}

/** The snapshot that the last rebuild made live, or null. */
export async function committedDirectorySnapshot(db: D1Database): Promise<string | null> {
	return (await readState(db)).get("committed_snapshot") || null;
}

/** Starts the restore of the directory. Throws a `BackupRefusal` when the directory cannot take the snapshot. */
export async function beginDirectoryRestore(
	db: D1Database,
	rules: DirectoryRestoreRules,
	input: { restoreId: string; snapshotId: string; ddl: readonly DdlItem[]; migrations: readonly string[] },
): Promise<void> {
	if (!(await rules.isEmpty(db))) throw new BackupRefusal("conflict", NOT_EMPTY);
	// The objects of a rebuild hold its snapshot. A rebuild of a different snapshot would leave them under a hold that
	// never ends, with their rows of the first snapshot.
	const started = (await readState(db)).get("snapshot_id");
	if (started && started !== input.snapshotId) {
		throw new BackupRefusal(
			"conflict",
			`A rebuild from the snapshot ${started} started on this instance. Finish it, or rebuild into a new install.`,
		);
	}
	const { results } = await db.prepare("SELECT name FROM d1_migrations ORDER BY name").all<{ name: string }>();
	const target = results.map((row) => row.name);
	const snapshot = [...input.migrations].sort();
	if (target.join("\n") !== snapshot.join("\n")) {
		throw new BackupRefusal(
			"conflict",
			"The snapshot and this instance have different D1 migrations. Install the release of the snapshot, rebuild, then upgrade.",
		);
	}
	const { results: present } = await db
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
		.all<{ name: string }>();
	const targetTables = new Set(present.map((row) => row.name));
	const copied: string[] = [];
	const inSnapshot = new Set<string>();
	for (const item of input.ddl) {
		if (item.type !== "table" || isInternalName(item.name)) continue;
		if (!IDENTIFIER.test(item.name)) {
			throw new BackupRefusal("invalid", `The schema has a table with a name that a rebuild cannot use: ${item.name}.`);
		}
		if (!targetTables.has(item.name) || !Object.hasOwn(rules.tables, item.name)) {
			throw new BackupRefusal("invalid", `The snapshot has the table ${item.name}, and this release does not have it.`);
		}
		inSnapshot.add(item.name);
		if (rules.tables[item.name] === "copy") copied.push(item.name);
	}
	// The commit empties each table of the order. A snapshot without one of them would leave that table empty.
	const missing = rules.order.filter((table) => targetTables.has(table) && !inSnapshot.has(table));
	if (missing.length > 0) {
		throw new BackupRefusal("invalid", `The snapshot has no table ${missing.join(", ")}. The backup is not complete.`);
	}
	const old = await stagingTables(db);
	const statements = [
		db.prepare(`CREATE TABLE IF NOT EXISTS ${STATE} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`),
		// A second rebuild can start, or go live, after the checks above. The state of that rebuild must stay, so the
		// guards check both again in the batch.
		rules.emptyGuard(db),
		db
			.prepare(
				`INSERT INTO ${STATE} (key, value) VALUES ('guard', CASE WHEN COALESCE((SELECT value FROM ${STATE} WHERE key = 'snapshot_id'), ?2) = ?2 THEN ?1 END) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
			)
			.bind(input.restoreId, input.snapshotId),
		...old.map((name) => db.prepare(`DROP TABLE IF EXISTS ${quote(name)}`)),
		// A begin runs only on an empty directory, so a `committed_snapshot` of an earlier rebuild is not live. It must
		// go: a hold of the same snapshot would end before the commit (`rebuildHold`).
		db.prepare(`DELETE FROM ${STATE}`),
		setState(db, "restore_id", input.restoreId),
		setState(db, "snapshot_id", input.snapshotId),
		setState(db, "tables", JSON.stringify(copied)),
		setState(db, "seq", "0"),
		setState(db, "sequence", "[]"),
		setState(db, "end", ""),
	];
	try {
		await db.batch(statements);
	} catch (error) {
		if (!(await rules.isEmpty(db))) throw new BackupRefusal("conflict", NOT_EMPTY);
		const now = (await readState(db)).get("snapshot_id");
		if (now && now !== input.snapshotId) {
			throw new BackupRefusal(
				"conflict",
				`A rebuild from the snapshot ${now} started on this instance at the same time.`,
			);
		}
		throw error;
	}
}

function requireRestore(state: Map<string, string>, restoreId: string): void {
	const current = state.get("restore_id");
	if (current === undefined) throw new BackupRefusal("not_found", "No rebuild of the directory has started.");
	if (current !== restoreId) {
		throw new BackupRefusal("conflict", "A newer rebuild of the directory started. Start the rebuild again.");
	}
}

/** Splits the rows into JSON arrays of at most `ROWS_JSON_BYTES` each. A larger row goes alone. */
function rowChunks(rows: readonly unknown[][]): string[] {
	const chunks: string[] = [];
	let current: string[] = [];
	let bytes = 2;
	for (const row of rows) {
		const json = JSON.stringify(row);
		if (current.length > 0 && bytes + json.length + 1 > ROWS_JSON_BYTES) {
			chunks.push(`[${current.join(",")}]`);
			current = [];
			bytes = 2;
		}
		current.push(json);
		bytes += json.length + 1;
	}
	if (current.length > 0) chunks.push(`[${current.join(",")}]`);
	return chunks;
}

function checkValue(table: string, value: unknown): void {
	if (value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) return;
	throw new BackupRefusal("invalid", `A row of ${table} has a value that the directory cannot hold.`);
}

/** Stages the next records of the directory. A repeated `seq` changes nothing, so a retry is safe. */
export async function directoryRestoreRows(
	db: D1Database,
	rules: DirectoryRestoreRules,
	input: { restoreId: string; seq: number; records: readonly unknown[] },
): Promise<{ acceptedSeq: number }> {
	const state = await readState(db);
	if (state.get("committed") === input.restoreId) return { acceptedSeq: input.seq };
	requireRestore(state, input.restoreId);
	const seq = Number(state.get("seq") ?? 0);
	if (input.seq <= seq) return { acceptedSeq: seq };
	if (input.seq !== seq + 1) {
		throw new BackupRefusal("conflict", `The next rows must have seq ${seq + 1}, not ${input.seq}.`);
	}
	const tables = new Set(JSON.parse(state.get("tables") ?? "[]") as string[]);
	const staged = new Set(await stagingTables(db));
	const known = new Map<string, string[]>();
	const statements: D1PreparedStatement[] = [];
	let sequence = JSON.parse(state.get("sequence") ?? "[]") as [string, number][];
	let end: string | null = null;
	for (const raw of input.records) {
		const record = raw as BackupRecord;
		if (typeof record !== "object" || record === null) throw new BackupRefusal("invalid", "A record is not an object.");
		if (record.t === "rows") {
			if (!tables.has(record.table)) throw new BackupRefusal("invalid", `The schema has no table ${record.table}.`);
			if (rules.compared.includes(record.table)) continue;
			statements.push(...(await stageRows(db, record, staged, known)));
		} else if (record.t === "sequence") {
			if (!Array.isArray(record.rows)) throw new BackupRefusal("invalid", "The sequence record has no rows.");
			sequence = [
				...sequence,
				...record.rows.filter(
					(row): row is [string, number] =>
						Array.isArray(row) && tables.has(row[0]) && typeof row[1] === "number" && Number.isInteger(row[1]),
				),
			];
		} else if (record.t === "end") {
			if (typeof record.tables !== "object" || record.tables === null) {
				throw new BackupRefusal("invalid", "The end record has no counts.");
			}
			end = JSON.stringify(record.tables);
		} else if (record.t !== "header" && record.t !== "ddl") {
			throw new BackupRefusal("invalid", "A record has a type that the rebuild of the directory does not know.");
		}
	}
	await guarded(db, rules, input.restoreId, seq, [
		...guard(db, rules, input.restoreId, seq),
		...statements,
		// New rows change the counts, so the commit checks them again.
		db.prepare(`DELETE FROM ${STATE} WHERE key = 'checked'`),
		setState(db, "sequence", JSON.stringify(sequence)),
		...(end === null ? [] : [setState(db, "end", end)]),
		setState(db, "seq", String(input.seq)),
	]);
	return { acceptedSeq: input.seq };
}

/** The statements that stage the rows of one record. Each column must be a column of the table, or `__rowid`. */
async function stageRows(
	db: D1Database,
	record: Extract<BackupRecord, { t: "rows" }>,
	staged: Set<string>,
	known: Map<string, string[]>,
): Promise<D1PreparedStatement[]> {
	if (!Array.isArray(record.columns) || record.columns.length === 0 || !Array.isArray(record.rows)) {
		throw new BackupRefusal("invalid", `The rows of ${record.table} have no columns.`);
	}
	if (new Set(record.columns).size !== record.columns.length) {
		throw new BackupRefusal("invalid", `The rows of ${record.table} have a column two times.`);
	}
	let target = known.get(record.table);
	if (!target) {
		target = await columnsOf(db, record.table);
		known.set(record.table, target);
	}
	for (const column of record.columns) {
		if (typeof column !== "string" || !IDENTIFIER.test(column) || (column !== "__rowid" && !target.includes(column))) {
			throw new BackupRefusal("invalid", `The rows of ${record.table} have a column that this release does not have.`);
		}
	}
	const staging = `${STAGING}${record.table}`;
	const statements: D1PreparedStatement[] = [];
	if (staged.has(staging)) {
		const existing = known.get(staging) ?? (await columnsOf(db, staging));
		known.set(staging, existing);
		if (existing.join(",") !== record.columns.join(",")) {
			throw new BackupRefusal("invalid", `The rows of ${record.table} have columns that differ from its earlier rows.`);
		}
	} else {
		statements.push(db.prepare(`CREATE TABLE ${quote(staging)} (${record.columns.map(quote).join(", ")})`));
		staged.add(staging);
		known.set(staging, [...record.columns]);
	}
	for (const row of record.rows) {
		if (!Array.isArray(row) || row.length !== record.columns.length) {
			throw new BackupRefusal("invalid", `A row of ${record.table} does not match its columns.`);
		}
		for (const value of row) checkValue(record.table, value);
	}
	const select = record.columns.map((_, index) => `json_extract(value, '$[${index}]')`).join(", ");
	const insert = `INSERT INTO ${quote(staging)} (${record.columns.map(quote).join(", ")}) SELECT ${select} FROM json_each(?)`;
	for (const chunk of rowChunks(record.rows as unknown[][])) statements.push(db.prepare(insert).bind(chunk));
	return statements;
}

interface ForeignKey {
	parent: string;
	from: string[];
	to: string[];
}

/** The foreign keys of a table, with the parent columns resolved. */
async function foreignKeys(db: D1Database, table: string): Promise<ForeignKey[]> {
	const { results } = await db.prepare(`PRAGMA foreign_key_list(${quote(table)})`).all<{
		id: number;
		seq: number;
		table: string;
		from: string;
		to: string | null;
	}>();
	const byId = new Map<number, ForeignKey>();
	for (const row of [...results].sort((a, b) => a.id - b.id || a.seq - b.seq)) {
		const key = byId.get(row.id) ?? { parent: row.table, from: [], to: [] };
		key.from.push(row.from);
		key.to.push(row.to ?? "");
		byId.set(row.id, key);
	}
	const keys = [...byId.values()];
	for (const key of keys) {
		if (key.to.every((column) => column !== "")) continue;
		const { results: info } = await db
			.prepare(`PRAGMA table_info(${quote(key.parent)})`)
			.all<{ name: string; pk: number }>();
		const pk = info.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk);
		key.to = pk.length > 0 ? pk.map((column) => column.name) : ["__rowid"];
	}
	return keys;
}

/**
 * Deletes each staged row that points to a row that is not in the snapshot, and returns the count. A snapshot is not
 * a point in time, so a person can go away between two pages of the directory. A deleted row can leave a new orphan,
 * so the check runs again until it finds none.
 */
async function dropOrphans(db: D1Database, order: readonly string[], staged: ReadonlySet<string>): Promise<number> {
	const checks: D1PreparedStatement[] = [];
	for (const table of order) {
		const staging = `${STAGING}${table}`;
		if (!staged.has(staging)) continue;
		const columns = new Set(await columnsOf(db, staging));
		for (const key of await foreignKeys(db, table)) {
			if (!key.from.every((column) => columns.has(column))) continue;
			const parent = `${STAGING}${key.parent}`;
			const notNull = key.from.map((column) => `c.${quote(column)} IS NOT NULL`).join(" AND ");
			const missing = staged.has(parent)
				? `NOT EXISTS (SELECT 1 FROM ${quote(parent)} AS p WHERE ${key.from
						.map((column, index) => `p.${quote(key.to[index] as string)} = c.${quote(column)}`)
						.join(" AND ")})`
				: "1";
			checks.push(db.prepare(`DELETE FROM ${quote(staging)} AS c WHERE ${notNull} AND ${missing}`));
		}
	}
	if (checks.length === 0) return 0;
	let dropped = 0;
	for (let pass = 0; pass < 10; pass++) {
		const results = await db.batch(checks);
		const changes = results.reduce((sum, result) => sum + (result.meta.changes ?? 0), 0);
		if (changes === 0) return dropped;
		dropped += changes;
	}
	throw new BackupRefusal("conflict", "The snapshot has rows that point to rows that are not in the snapshot.");
}

/**
 * Replaces the copied tables of the directory with the staged rows in one batch, and runs `statements` in the same
 * batch. The directory is live after this call. A second commit of the same restore changes nothing.
 */
export async function commitDirectoryRestore(
	db: D1Database,
	rules: DirectoryRestoreRules,
	input: { restoreId: string; now: Date; statements: readonly CommitStatement[] },
): Promise<DirectoryCommitResult> {
	const state = await readState(db);
	if (state.get("committed") === input.restoreId) {
		return {
			tables: JSON.parse(state.get("counts") ?? "{}"),
			orphanRows: Number(state.get("orphan_rows") ?? 0),
			alreadyCommitted: true,
			changes: JSON.parse(state.get("changes") ?? "{}"),
		};
	}
	requireRestore(state, input.restoreId);
	if (!(await rules.isEmpty(db))) throw new BackupRefusal("conflict", NOT_EMPTY);
	const end = state.get("end");
	if (!end) throw new BackupRefusal("invalid", "The rebuild has no end record. Send all the records of the directory.");
	const expected = JSON.parse(end) as Record<string, number>;
	// Each copied table needs its count, so a cut snapshot cannot leave a table empty.
	const tables = JSON.parse(state.get("tables") ?? "[]") as string[];
	const uncounted = tables.filter((table) => !rules.compared.includes(table) && !Object.hasOwn(expected, table));
	if (uncounted.length > 0) {
		throw new BackupRefusal("invalid", `The end record has no count of ${uncounted.join(", ")}.`);
	}
	const staged = new Set(await stagingTables(db));
	const count = async (table: string): Promise<number> => {
		const staging = `${STAGING}${table}`;
		if (!staged.has(staging)) return 0;
		const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${quote(staging)}`).first<{ n: number }>();
		return row?.n ?? 0;
	};
	// The check of the orphans deletes staged rows. So a retry of a commit that failed after it does not count again.
	if (state.get("checked") !== input.restoreId) {
		for (const [table, rows] of Object.entries(expected)) {
			if (rules.compared.includes(table)) continue;
			const found = await count(table);
			if (found !== rows) {
				throw new BackupRefusal("invalid", `The rebuild has ${found} rows of ${table}, and the snapshot has ${rows}.`);
			}
		}
		await setState(db, "checked", input.restoreId).run();
	}
	const orphanRows = Number(state.get("orphan_rows") ?? 0) + (await dropOrphans(db, rules.order, staged));
	await setState(db, "orphan_rows", String(orphanRows)).run();
	const counts: Record<string, number> = {};
	for (const table of rules.order) if (staged.has(`${STAGING}${table}`)) counts[table] = await count(table);

	const statements: D1PreparedStatement[] = [
		...guard(db, rules, input.restoreId, null),
		db.prepare("PRAGMA defer_foreign_keys = ON"),
	];
	for (const table of [...rules.order].reverse()) statements.push(db.prepare(`DELETE FROM ${quote(table)}`));
	for (const table of rules.order) {
		const staging = `${STAGING}${table}`;
		if (!staged.has(staging)) continue;
		const columns = await columnsOf(db, staging);
		const target = columns.map((column) => (column === "__rowid" ? "rowid" : quote(column)));
		statements.push(
			db.prepare(
				`INSERT INTO ${quote(table)} (${target.join(", ")}) SELECT ${columns.map(quote).join(", ")} FROM ${quote(staging)}`,
			),
		);
	}
	const sequence = JSON.parse(state.get("sequence") ?? "[]") as [string, number][];
	for (const [name, seq] of sequence) {
		if (!rules.order.includes(name)) continue;
		statements.push(db.prepare("DELETE FROM sqlite_sequence WHERE name = ?").bind(name));
		statements.push(db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").bind(name, seq));
	}
	const first = statements.length;
	statements.push(...input.statements.map((entry) => entry.statement));
	const snapshotId = state.get("snapshot_id") ?? "";
	const committedAt = input.now.toISOString();
	// The changes of the statements of the caller are known only after the batch. The cleanup batch puts them in the
	// state for a second commit. When the cleanup fails, a second commit gives no changes.
	const results = await guarded(db, rules, input.restoreId, null, [
		...statements,
		setState(db, "committed", input.restoreId),
		setState(db, "committed_snapshot", snapshotId),
		setState(db, "committed_at", committedAt),
		setState(db, "counts", JSON.stringify(counts)),
	]);
	const changes: Record<string, number> = {};
	input.statements.forEach((entry, index) => {
		changes[entry.name] = (changes[entry.name] ?? 0) + (results[first + index]?.meta.changes ?? 0);
	});
	// The directory is live. The cleanup below can fail; a later rebuild drops what is left.
	try {
		await db.batch([
			setState(db, "changes", JSON.stringify(changes)),
			...[...staged].map((name) => db.prepare(`DROP TABLE IF EXISTS ${quote(name)}`)),
		]);
	} catch {
		// The staging tables are hidden from the backups and from the instance.
	}
	return { tables: counts, orphanRows, alreadyCommitted: false, changes };
}

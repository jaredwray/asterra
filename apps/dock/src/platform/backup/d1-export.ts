import { BACKUP_FORMAT } from "@asterra/contracts";
import { base64ToBytes, bytesToBase64 } from "../crypto/crypto.ts";
import { log } from "../log/log.ts";
import {
	type BackupRecord,
	coveredTables,
	d1Reader,
	type ExportInput,
	type ExportPage,
	exportPage,
	FIRST_READ_ROWS,
	isVirtual,
	quote,
	READ_ROWS,
	SCHEMA_QUERY,
	type SqlValue,
	schemaItems,
	schemaOf,
	type TablePlan,
	tablePlan,
} from "./export.ts";
import { BackupRefusal, type BackupTables } from "./tables.ts";

// The export of the D1 directory from one snapshot. D1 has no transaction across calls, so the pages of a live read
// can come from different times. Thus the first page copies the rows of each copied table into `__backup_export_rows`
// in one batch. A batch is one transaction, so the copy is one state of the directory. Each later page reads only the
// copy, and the last page deletes it. A write to the directory during the export is not in the export, and it does
// not stop the export.
// - Each export has its own copy, so two exports at the same time do not stop each other. At most
//   `DIRECTORY_EXPORT_LIMITS.live` copies exist at one time.
// - A copy that no page read for `idleMs` goes (an export that stopped). The first page of each export and the hourly
//   scheduled job delete them. The next page of that export then gets `conflict`. When the copies are full, a first
//   page also deletes each copy that no page read for `evictMs` (for example, the copy of an export that crashed).
// - A first page with an idempotency key stores the key with its copy. A retry of that first page (the CLI retries a
//   page whose answer it lost) gives the first page of the same copy, and makes no new copy. The last page deletes the
//   copy, so the retry of a one-page export makes a new copy: a new state, but still one state.
// - A directory that is larger than `maxBytes` gets no copy, and neither does a copy that fails (for example, a value
//   with bytes, or a limit of D1). The first page then gets `conflict`. The caller then reads the directory with
//   `allowChanges`, live, as before. That export can mix two times.
// - The cursor of a snapshot starts with `x:`. The id in it is only a bound value, never a part of a name.
// - The reset of setup and the commit of a rebuild drop both tables (`EXPORT_TABLES`).

const STATE = "__backup_export";
const ROWS = "__backup_export_rows";
const CURSOR_PREFIX = "x:";
const ID = /^[0-9a-f]{32}$/;

/** The tables of the snapshots. The reset of setup and the commit of a rebuild drop them. */
export const EXPORT_TABLES: readonly string[] = [ROWS, STATE];

export const DIRECTORY_EXPORT_LIMITS = {
	/**
	 * The largest directory (all of D1, in bytes) that gets a snapshot. The copy holds the writes of D1 while it runs.
	 * The value is provisional: the time of a copy on Cloudflare is not measured yet.
	 */
	maxBytes: 512 * 1024 * 1024,
	/** The most snapshots at one time. */
	live: 2,
	/** The time after the last page of an export, after which its snapshot goes (an export that stopped). */
	idleMs: 15 * 60 * 1000,
	/**
	 * When the snapshots are full: the time after the last page, after which a new export deletes a snapshot. A retried
	 * first page uses its snapshot again (the idempotency key), so this is only for an export that crashed. It is much
	 * longer than the time between two pages of the CLI, with its retries.
	 */
	evictMs: 5 * 60 * 1000,
};

const CREATE_STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS ${STATE} (
		id TEXT PRIMARY KEY NOT NULL,
		created_at INTEGER NOT NULL,
		used_at INTEGER NOT NULL,
		schema_version INTEGER NOT NULL,
		ddl TEXT NOT NULL,
		sequence TEXT NOT NULL,
		tables TEXT NOT NULL,
		counts TEXT NOT NULL DEFAULT '{}',
		idem TEXT UNIQUE
	)`,
	`CREATE TABLE IF NOT EXISTS ${ROWS} (
		seq INTEGER PRIMARY KEY,
		export_id TEXT NOT NULL,
		tbl INTEGER NOT NULL,
		row TEXT NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS ${ROWS}_page ON ${ROWS} (export_id, tbl)`,
];

interface SnapshotTable {
	name: string;
	columns: string[];
}

interface SnapshotState {
	id: string;
	createdAt: number;
	schemaVersion: number;
	ddl: string;
	sequence: [string, number][];
	tables: SnapshotTable[];
	/** The rows that the copy holds, by the index of the table. */
	counts: Record<string, number>;
}

interface SnapshotCursor {
	/** The id of the export. */
	x: string;
	/** The index of the table in the list of the snapshot. */
	t: number;
	/** The `seq` of the last row that a page sent, or 0. */
	k: number;
	/** The rows of each table so far. */
	n: Record<string, number>;
}

function encodeCursor(cursor: SnapshotCursor): string {
	return CURSOR_PREFIX + bytesToBase64(new TextEncoder().encode(JSON.stringify(cursor)));
}

function decodeCursor(text: string): SnapshotCursor {
	try {
		const value = JSON.parse(new TextDecoder().decode(base64ToBytes(text.slice(CURSOR_PREFIX.length))));
		if (
			typeof value?.x === "string" &&
			ID.test(value.x) &&
			Number.isInteger(value.t) &&
			value.t >= 0 &&
			Number.isInteger(value.k) &&
			value.k >= 0 &&
			typeof value.n === "object" &&
			value.n !== null
		) {
			return value as SnapshotCursor;
		}
	} catch {
		// Falls through to the refusal.
	}
	throw new BackupRefusal("invalid", "The cursor is not a cursor of this export.");
}

/** The schema version of the directory: the count of its D1 migrations. */
async function liveSchemaVersion(db: D1Database): Promise<number> {
	return (await db.prepare("SELECT COUNT(*) AS n FROM d1_migrations").first<{ n: number }>())?.n ?? 0;
}

/**
 * Reads the next page of the export of the directory. Without `allowChanges` the export reads one snapshot, so all
 * of its pages are one state. With `allowChanges` it reads the live tables.
 */
export async function exportDirectoryPage(
	db: D1Database,
	tables: BackupTables,
	input: ExportInput & { now: Date; idempotencyKey?: string | null },
): Promise<ExportPage> {
	const live = input.cursor !== null && !input.cursor.startsWith(CURSOR_PREFIX);
	// A cursor of a live read goes on only with `allowChanges`: without it, the pages must be one state.
	if (live && !input.allowChanges) {
		throw new BackupRefusal(
			"invalid",
			"The cursor is of an export with allow_changes. Send allow_changes again, or start the export again.",
		);
	}
	if (live || (input.cursor === null && input.allowChanges)) {
		return exportPage(d1Reader(db), tables, { ...input, schemaVersion: await liveSchemaVersion(db) });
	}
	if (input.cursor === null) {
		const key = input.idempotencyKey ?? null;
		const state =
			(key === null ? null : await stateOfKey(db, key, input.now)) ?? (await startSnapshot(db, tables, input.now, key));
		const records: BackupRecord[] = [
			{
				t: "header",
				format: BACKUP_FORMAT,
				schema_version: state.schemaVersion,
				exported_at: new Date(state.createdAt).toISOString(),
			},
			{ t: "ddl", items: schemaOf(JSON.parse(state.ddl)) },
		];
		return readSnapshot(db, state, { x: state.id, t: 0, k: 0, n: {} }, records, input.maxBytes);
	}
	const cursor = decodeCursor(input.cursor);
	const gone = new BackupRefusal(
		"conflict",
		"The snapshot of this export is gone: the export ended, or no page read it for 15 minutes. Start the export of the directory again.",
	);
	// A reset of setup or the commit of a rebuild can drop the tables between two reads of this page.
	try {
		const state = await readState(db, cursor.x);
		if (state === null) throw gone;
		const touched = await db
			.prepare(`UPDATE ${STATE} SET used_at = ? WHERE id = ?`)
			.bind(input.now.getTime(), state.id)
			.run();
		if (touched.meta.changes !== 1) throw gone;
		return await readSnapshot(db, state, cursor, [], input.maxBytes);
	} catch (error) {
		if (error instanceof Error && /no such table/i.test(error.message)) throw gone;
		throw error;
	}
}

async function readState(db: D1Database, id: string): Promise<SnapshotState | null> {
	const exists = await db
		.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
		.bind(STATE)
		.first();
	if (exists === null) return null;
	const row = await db
		.prepare(`SELECT id, created_at, schema_version, ddl, sequence, tables, counts FROM ${STATE} WHERE id = ?`)
		.bind(id)
		.first<{
			id: string;
			created_at: number;
			schema_version: number;
			ddl: string;
			sequence: string;
			tables: string;
			counts: string;
		}>();
	if (row === null) return null;
	return {
		id: row.id,
		createdAt: row.created_at,
		schemaVersion: row.schema_version,
		ddl: row.ddl,
		sequence: JSON.parse(row.sequence) as [string, number][],
		tables: JSON.parse(row.tables) as SnapshotTable[],
		counts: JSON.parse(row.counts) as Record<string, number>,
	};
}

/**
 * The snapshot of an idempotency key, with its `used_at` set to now, or null. A retried first page reads it again from
 * its start.
 */
async function stateOfKey(db: D1Database, key: string, now: Date): Promise<SnapshotState | null> {
	try {
		const exists = await db
			.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
			.bind(STATE)
			.first();
		if (exists === null) return null;
		const row = await db.prepare(`SELECT id FROM ${STATE} WHERE idem = ?`).bind(key).first<{ id: string }>();
		if (row === null) return null;
		const touched = await db.prepare(`UPDATE ${STATE} SET used_at = ? WHERE id = ?`).bind(now.getTime(), row.id).run();
		if (touched.meta.changes !== 1) return null;
		return await readState(db, row.id);
	} catch (error) {
		// A reset of setup or the commit of a rebuild can drop the tables between two reads.
		if (error instanceof Error && /no such table/i.test(error.message)) return null;
		throw error;
	}
}

/** The statements that delete each snapshot that is older than the limit, and the rows of each export with no state. */
function reapStatements(db: D1Database, now: number): D1PreparedStatement[] {
	const cutoff = now - DIRECTORY_EXPORT_LIMITS.idleMs;
	return [
		db.prepare(`DELETE FROM ${STATE} WHERE used_at <= ?`).bind(cutoff),
		db.prepare(`DELETE FROM ${ROWS} WHERE export_id NOT IN (SELECT id FROM ${STATE})`),
	];
}

/** Deletes the snapshots of exports that stopped. The hourly scheduled job calls it. Returns the snapshots that went. */
export async function reapDirectoryExports(db: D1Database, now: number): Promise<number> {
	const exists = await db
		.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
		.bind(STATE)
		.first();
	if (exists === null) return 0;
	const [states] = await db.batch(reapStatements(db, now));
	return states?.meta.changes ?? 0;
}

/**
 * The SQL that gives one copied row as the JSON text of an array of its values. JSON cannot hold bytes, so a value
 * with bytes fails the copy, and the export reads the directory live (the live export holds bytes as base64).
 */
function rowJson(plan: TablePlan): string {
	const values = plan.columns.map((column) => {
		const value = column === "__rowid" ? "rowid" : quote(column);
		return `json_quote(${value})`;
	});
	return `'[' || ${values.join(" || ',' || ")} || ']'`;
}

/** Copies the copied tables into a new snapshot, in one batch. Throws `conflict` when the directory gets no snapshot. */
async function startSnapshot(
	db: D1Database,
	tables: BackupTables,
	now: Date,
	key: string | null,
): Promise<SnapshotState> {
	const prepared = await db.batch([
		...CREATE_STATEMENTS.map((statement) => db.prepare(statement)),
		// A full set of snapshots loses each one that no page read for `evictMs`, before the reap of the rows.
		db
			.prepare(`DELETE FROM ${STATE} WHERE (SELECT COUNT(*) FROM ${STATE}) >= ? AND used_at <= ?`)
			.bind(DIRECTORY_EXPORT_LIMITS.live, now.getTime() - DIRECTORY_EXPORT_LIMITS.evictMs),
		...reapStatements(db, now.getTime()),
	]);
	const size = prepared.at(-1)?.meta.size_after ?? 0;
	if (size > DIRECTORY_EXPORT_LIMITS.maxBytes) {
		throw new BackupRefusal(
			"conflict",
			"The directory is too large for a snapshot. Read it with allow_changes: its pages can then come from different times.",
		);
	}
	const reader = d1Reader(db);
	const items = await schemaItems(reader);
	const copied = coveredTables(items, tables);
	const byName = new Map(items.map((item) => [item.name, item]));
	const plans: TablePlan[] = [];
	for (const name of copied) {
		const item = byName.get(name);
		if (!item) continue;
		if (isVirtual(item.sql)) {
			throw new BackupRefusal(
				"invalid",
				`The table ${name} is a virtual table. A snapshot of the directory cannot copy it.`,
			);
		}
		plans.push(await tablePlan(reader, item));
	}
	const hasSequence = (await reader.all("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'")).length > 0;
	const id = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	const snapshotTables: SnapshotTable[] = plans.map((plan) => ({ name: plan.table, columns: plan.columns }));
	try {
		await db.batch([
			// The id is NOT NULL, so a full set of snapshots fails the batch before the copy. The schema, the migrations
			// and the counters come from the same transaction as the rows.
			db
				.prepare(
					`INSERT INTO ${STATE} (id, created_at, used_at, schema_version, ddl, sequence, tables, idem) VALUES (
						CASE WHEN (SELECT COUNT(*) FROM ${STATE}) < ?2 THEN ?1 END, ?3, ?3,
						(SELECT COUNT(*) FROM d1_migrations),
						(SELECT json_group_array(json_object('type', type, 'name', name, 'tbl_name', tbl_name, 'sql', sql)) FROM (${SCHEMA_QUERY})),
						${hasSequence ? "(SELECT json_group_array(json_array(name, seq)) FROM sqlite_sequence)" : "'[]'"},
						?4, ?5)`,
				)
				.bind(id, DIRECTORY_EXPORT_LIMITS.live, now.getTime(), JSON.stringify(snapshotTables), key),
			...plans.map((plan, index) =>
				db
					.prepare(
						`INSERT INTO ${ROWS} (export_id, tbl, row) SELECT ?1, ?2, ${rowJson(plan)} FROM ${quote(plan.table)} ORDER BY ${plan.key.map((column) => (column === "__rowid" ? "rowid" : quote(column))).join(", ")}`,
					)
					.bind(id, index),
			),
			// The last page compares its rows with these counts, so a copy that lost rows never gives a short export. The
			// time of the last page is the end of the copy, not the start of the request: a long copy must not look idle.
			db
				.prepare(
					`UPDATE ${STATE} SET
						counts = (SELECT json_group_object(tbl, n) FROM (SELECT tbl, COUNT(*) AS n FROM ${ROWS} WHERE export_id = ?1 GROUP BY tbl)),
						used_at = MAX(used_at, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
					WHERE id = ?1`,
				)
				.bind(id),
		]);
	} catch (error) {
		// Two first pages with the same key at the same time: the key is UNIQUE, so the second one uses the first copy.
		const same = key === null ? null : await stateOfKey(db, key, now);
		if (same !== null) return same;
		// A reset of setup or the commit of a rebuild can drop the tables before the copy.
		const live = await db
			.prepare(`SELECT COUNT(*) AS n FROM ${STATE}`)
			.first<{ n: number }>()
			.catch(() => null);
		if ((live?.n ?? 0) >= DIRECTORY_EXPORT_LIMITS.live) {
			throw new BackupRefusal(
				"conflict",
				`${DIRECTORY_EXPORT_LIMITS.live} exports of the directory run at this time. Start this export again later.`,
			);
		}
		// The batch is one transaction, so a failed copy leaves nothing. The caller reads the directory live instead.
		log("warn", "the snapshot of a directory export failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		throw new BackupRefusal(
			"conflict",
			"The directory got no snapshot: its copy failed. Read it with allow_changes: its pages can then come from different times.",
		);
	}
	const state = await readState(db, id);
	if (state === null)
		throw new BackupRefusal("conflict", "The snapshot of this export is gone. Start the export again.");
	// A migration between the plan and the copy would give rows that do not match their schema.
	if (JSON.stringify(schemaOf(JSON.parse(state.ddl))) !== JSON.stringify(items)) {
		await deleteSnapshot(db, id);
		throw new BackupRefusal(
			"conflict",
			"The schema of the directory changed at the start of its export. Start the export again.",
		);
	}
	return state;
}

async function deleteSnapshot(db: D1Database, id: string): Promise<void> {
	await db.batch([
		db.prepare(`DELETE FROM ${ROWS} WHERE export_id = ?`).bind(id),
		db.prepare(`DELETE FROM ${STATE} WHERE id = ?`).bind(id),
	]);
}

function decodeRow(text: string, width: number): SqlValue[] {
	const values = JSON.parse(text) as unknown[];
	if (!Array.isArray(values) || values.length !== width) {
		throw new BackupRefusal("conflict", "A row of the snapshot does not match its columns. Start the export again.");
	}
	for (const value of values) {
		if (value !== null && typeof value !== "string" && typeof value !== "number") {
			throw new BackupRefusal("conflict", "A row of the snapshot has a value that a backup cannot hold.");
		}
	}
	return values as SqlValue[];
}

/** Reads the next rows of a snapshot into the page. The last page adds the counters and the end, and deletes it. */
async function readSnapshot(
	db: D1Database,
	state: SnapshotState,
	start: SnapshotCursor,
	records: BackupRecord[],
	maxBytes: number,
): Promise<ExportPage> {
	let cursor = start;
	let bytes = JSON.stringify(records).length;
	while (cursor.t < state.tables.length) {
		const table = state.tables[cursor.t] as SnapshotTable;
		let record: Extract<BackupRecord, { t: "rows" }> | null = null;
		let limit = FIRST_READ_ROWS;
		let largest = 1;
		for (;;) {
			const { results } = await db
				.prepare(`SELECT seq, row FROM ${ROWS} WHERE export_id = ?1 AND tbl = ?2 AND seq > ?3 ORDER BY seq LIMIT ?4`)
				.bind(state.id, cursor.t, cursor.k, limit)
				.all<{ seq: number; row: string }>();
			for (const row of results) {
				if (record === null) {
					record = { t: "rows", table: table.name, columns: table.columns, rows: [] };
					records.push(record);
					bytes += 64 + JSON.stringify(table.columns).length;
				}
				record.rows.push(decodeRow(row.row, table.columns.length));
				largest = Math.max(largest, row.row.length + 1);
				bytes += row.row.length + 1;
				cursor.k = row.seq;
				cursor.n[table.name] = (cursor.n[table.name] ?? 0) + 1;
				if (bytes >= maxBytes) return { records, nextCursor: encodeCursor(cursor) };
			}
			if (results.length < limit) break;
			limit = Math.min(READ_ROWS, Math.max(1, Math.floor((maxBytes - bytes) / largest) + 1));
		}
		cursor = { ...cursor, t: cursor.t + 1, k: 0 };
	}
	const copied = new Set(state.tables.map((table) => table.name));
	const sequence = state.sequence.filter(([name]) => copied.has(name)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	if (sequence.length > 0) records.push({ t: "sequence", rows: sequence.map(([name, seq]) => [name, Number(seq)]) });
	const counts: Record<string, number> = {};
	for (const table of state.tables) counts[table.name] = cursor.n[table.name] ?? 0;
	// A snapshot that went during the export gives fewer rows than its copy held: that export is not complete.
	if (state.tables.some((table, index) => counts[table.name] !== (state.counts[String(index)] ?? 0))) {
		await deleteSnapshot(db, state.id);
		throw new BackupRefusal(
			"conflict",
			"The snapshot of this export lost rows during the export. Start the export of the directory again.",
		);
	}
	records.push({ t: "end", tables: counts });
	// A retry of the last page then gets `conflict`, and the caller reads the directory again.
	await deleteSnapshot(db, state.id);
	return { records, nextCursor: null };
}

import { BACKUP_FORMAT } from "@asterra/contracts";
import { base64ToBytes, bytesToBase64 } from "../crypto/crypto.ts";
import { BackupCoverageError, BackupRefusal, type BackupTables } from "./tables.ts";

// The export of one SQLite store, page by page: the storage of a Durable Object or the D1 directory. A page is a
// list of records:
// - `header`: the format and the schema version of the store.
// - `ddl`: each table, index, trigger and view of the store, as `sqlite_master` has it (first page only).
// - `rows`: rows of one table that its rule copies, with the names of the columns.
// - `sequence`: the AUTOINCREMENT counters (`sqlite_sequence`).
// - `fts_config`: the options of each FTS5 table, such as `secure-delete`.
// - `end`: the number of rows of each table (last page only).
// The cursor holds the table and the sort key of the last row, so a page reads only its own rows. For a Durable
// Object it also holds a change stamp from the first page. A later page of a changed store is refused with
// `conflict`, so the export of one object is one consistent state, or the caller starts it again.

export type SqlValue = string | number | null | { $b64: string };

export interface DdlItem {
	type: "table" | "index" | "trigger" | "view";
	name: string;
	tbl_name: string;
	sql: string;
}

export type BackupRecord =
	| { t: "header"; format: number; schema_version: number; exported_at: string }
	| { t: "ddl"; items: DdlItem[] }
	| { t: "rows"; table: string; columns: string[]; rows: SqlValue[][] }
	| { t: "sequence"; rows: [string, number][] }
	| { t: "fts_config"; table: string; rows: [string, SqlValue][] }
	| { t: "end"; tables: Record<string, number> };

/** Reads rows of a SQLite store. The adapters below wrap Durable Object storage and D1. */
export interface SqlReader {
	all(query: string, params?: readonly unknown[]): Promise<Record<string, unknown>[]>;
}

export function durableObjectReader(sql: SqlStorage): SqlReader {
	return {
		all: async (query, params = []) => sql.exec(query, ...(params as SqlStorageValue[])).toArray(),
	};
}

export function d1Reader(db: D1Database): SqlReader {
	return {
		all: async (query, params = []) =>
			(
				await db
					.prepare(query)
					.bind(...params)
					.all<Record<string, unknown>>()
			).results,
	};
}

/** The shadow tables that FTS5 makes for a virtual table. They come back when the restore makes the virtual table. */
const FTS_SHADOWS = ["_data", "_idx", "_content", "_docsize", "_config"];

/**
 * True for a name of a table that SQLite, the runtime or the restore owns: `_cf_` in production, `__miniflare_` in
 * `wrangler dev`. A backup never copies one, and a restore never drops one.
 */
export function isInternalName(name: string): boolean {
	return /^(?:sqlite_|_cf_|__miniflare_|__backup_|__restore_)/i.test(name);
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Quotes an identifier. The callers pass only names that `IDENTIFIER` accepts, so this is a second guard. */
export function quote(name: string): string {
	if (!IDENTIFIER.test(name)) throw new BackupRefusal("invalid", `"${name.slice(0, 80)}" is not a valid name.`);
	return `"${name}"`;
}

/** The query of the schema items. `schemaOf` takes its rows. */
export const SCHEMA_QUERY = "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL";

/** The schema items of a store that a backup holds: no internal table and no FTS5 shadow table. */
export async function schemaItems(db: SqlReader): Promise<DdlItem[]> {
	return schemaOf((await db.all(SCHEMA_QUERY)) as { type: string; name: string; tbl_name: string; sql: string }[]);
}

/** The schema items that a backup holds, from the rows of `SCHEMA_QUERY`. */
export function schemaOf(rows: readonly { type: string; name: string; tbl_name: string; sql: string }[]): DdlItem[] {
	const virtual = rows.filter((row) => row.type === "table" && isVirtual(row.sql)).map((row) => row.name);
	const shadows = new Set(virtual.flatMap((name) => FTS_SHADOWS.map((suffix) => `${name}${suffix}`)));
	return rows
		.filter(
			(row): row is DdlItem =>
				(row.type === "table" || row.type === "index" || row.type === "trigger" || row.type === "view") &&
				!isInternalName(row.name) &&
				!isInternalName(row.tbl_name) &&
				!shadows.has(row.name) &&
				!shadows.has(row.tbl_name),
		)
		.map(({ type, name, tbl_name, sql }) => ({ type, name, tbl_name, sql }));
}

export function isVirtual(sql: string): boolean {
	return /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(sql);
}

function isWithoutRowid(sql: string): boolean {
	return /\)\s*(?:STRICT\s*,\s*)?WITHOUT\s+ROWID\s*(?:,\s*STRICT\s*)?;?\s*$/i.test(sql);
}

/** Throws `BackupCoverageError` when a table of the store has no rule. Returns the names of the copied tables, in order. */
export function coveredTables(items: readonly DdlItem[], tables: BackupTables): string[] {
	const names = items.filter((item) => item.type === "table").map((item) => item.name);
	const missing = names.filter((name) => !Object.hasOwn(tables, name));
	if (missing.length > 0) throw new BackupCoverageError(missing.sort());
	return names.filter((name) => tables[name] === "copy").sort();
}

export interface TablePlan {
	table: string;
	/** The columns of each row, as the record names them. `__rowid` is the rowid of a table without an alias of it. */
	columns: string[];
	select: string;
	/** The sort key: the columns that the cursor holds. */
	key: string[];
	virtual: boolean;
}

/** How to read one table in pages: its columns and its sort key. */
export async function tablePlan(db: SqlReader, item: DdlItem): Promise<TablePlan> {
	const info = (await db.all(`PRAGMA table_info(${quote(item.name)})`)) as {
		name: string;
		type: string;
		pk: number;
	}[];
	const names = info.map((column) => column.name);
	for (const name of names) quote(name);
	const virtual = isVirtual(item.sql);
	const pk = info.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk);
	if (!virtual && isWithoutRowid(item.sql)) {
		return {
			table: item.name,
			columns: names,
			select: names.map(quote).join(", "),
			key: pk.map((column) => column.name),
			virtual,
		};
	}
	const alias = !virtual && pk.length === 1 && pk[0]?.type.toUpperCase() === "INTEGER" ? pk[0].name : null;
	if (alias !== null) {
		return { table: item.name, columns: names, select: names.map(quote).join(", "), key: [alias], virtual };
	}
	return {
		table: item.name,
		columns: ["__rowid", ...names],
		select: ["rowid AS __rowid", ...names.map(quote)].join(", "),
		key: ["__rowid"],
		virtual,
	};
}

export function encodeValue(value: unknown): SqlValue {
	if (value === null || value === undefined) return null;
	if (typeof value === "string" || typeof value === "number") return value;
	if (typeof value === "bigint") return Number(value);
	if (value instanceof ArrayBuffer) return { $b64: bytesToBase64(new Uint8Array(value)) };
	if (ArrayBuffer.isView(value)) {
		return { $b64: bytesToBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) };
	}
	if (Array.isArray(value) && value.every((byte) => typeof byte === "number")) {
		return { $b64: bytesToBase64(Uint8Array.from(value as number[])) };
	}
	return JSON.stringify(value);
}

export function decodeValue(value: unknown): SqlStorageValue {
	if (value === null || typeof value === "string" || typeof value === "number") return value;
	if (typeof value === "object" && value !== null && typeof (value as { $b64?: unknown }).$b64 === "string") {
		const bytes = base64ToBytes((value as { $b64: string }).$b64);
		return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
	}
	throw new BackupRefusal("invalid", "A row has a value that is not a string, a number, null or bytes.");
}

interface ExportCursor {
	/** The index of the table in the list of copied tables, or the length of the list after the last table. */
	t: number;
	/** The sort key of the last row of the table, or null before its first row. */
	k: SqlValue[] | null;
	/** The rows of each table so far. */
	n: Record<string, number>;
	/** The change stamp of the store at the first page, when the store has one. */
	s?: string;
}

function encodeCursor(cursor: ExportCursor): string {
	return bytesToBase64(new TextEncoder().encode(JSON.stringify(cursor)));
}

function decodeCursor(text: string): ExportCursor {
	try {
		const value = JSON.parse(new TextDecoder().decode(base64ToBytes(text))) as ExportCursor;
		if (
			typeof value.t === "number" &&
			(value.k === null || Array.isArray(value.k)) &&
			typeof value.n === "object" &&
			(value.s === undefined || typeof value.s === "string")
		) {
			return value;
		}
	} catch {
		// Falls through to the refusal.
	}
	throw new BackupRefusal("invalid", "The cursor is not a cursor of this export.");
}

export interface ExportInput {
	cursor: string | null;
	maxBytes: number;
	/** Read the next page also when the store changed after the first page. The pages then can disagree. */
	allowChanges?: boolean;
}

export interface ExportPage {
	records: BackupRecord[];
	nextCursor: string | null;
}

/**
 * The most rows of one read, and the rows of the first read of a table. A page can hold more than one read; it stops
 * at `maxBytes`. A row can hold a large mail body, so the next read asks for the rows that fit in the bytes that the
 * page has left, by the largest row so far. Thus one read never holds much more than the page in memory.
 */
export const READ_ROWS = 500;
export const FIRST_READ_ROWS = 16;

/** Reads the next page of a store. */
export async function exportPage(
	db: SqlReader,
	tables: BackupTables,
	input: ExportInput & { schemaVersion: number; now: Date; stamp?: string },
): Promise<ExportPage> {
	const items = await schemaItems(db);
	const copied = coveredTables(items, tables);
	const records: BackupRecord[] = [];
	let bytes = 0;
	let cursor: ExportCursor;
	if (input.cursor === null) {
		records.push(
			{ t: "header", format: BACKUP_FORMAT, schema_version: input.schemaVersion, exported_at: input.now.toISOString() },
			{ t: "ddl", items },
		);
		bytes = JSON.stringify(records).length;
		cursor = { t: 0, k: null, n: {}, ...(input.stamp === undefined ? {} : { s: input.stamp }) };
	} else {
		cursor = decodeCursor(input.cursor);
		if (cursor.s !== input.stamp && !input.allowChanges) {
			throw new BackupRefusal(
				"conflict",
				"The object changed during its export. Start the export of this object again.",
			);
		}
	}
	const byName = new Map(items.map((item) => [item.name, item]));
	while (cursor.t < copied.length) {
		const name = copied[cursor.t] as string;
		const item = byName.get(name);
		if (!item) throw new BackupRefusal("conflict", `The table ${name} is gone. Start the export of this object again.`);
		const plan = await tablePlan(db, item);
		let record: Extract<BackupRecord, { t: "rows" }> | null = null;
		let limit = FIRST_READ_ROWS;
		let largest = 1;
		for (;;) {
			const keyList = plan.key.map((column) => (column === "__rowid" ? "rowid" : quote(column)));
			const where =
				cursor.k === null
					? ""
					: keyList.length === 1
						? `WHERE ${keyList[0]} > ?`
						: `WHERE (${keyList.join(", ")}) > (${keyList.map(() => "?").join(", ")})`;
			const rows = await db.all(
				`SELECT ${plan.select} FROM ${quote(name)} ${where} ORDER BY ${keyList.join(", ")} LIMIT ${limit}`,
				cursor.k === null ? [] : cursor.k.map(decodeValue),
			);
			for (const row of rows) {
				const values = plan.columns.map((column) => encodeValue(row[column]));
				if (record === null) {
					record = { t: "rows", table: name, columns: plan.columns, rows: [] };
					records.push(record);
					bytes += 64 + JSON.stringify(plan.columns).length;
				}
				record.rows.push(values);
				const rowBytes = JSON.stringify(values).length + 1;
				largest = Math.max(largest, rowBytes);
				bytes += rowBytes;
				cursor.k = plan.key.map((column) => encodeValue(row[column]));
				cursor.n[name] = (cursor.n[name] ?? 0) + 1;
				if (bytes >= input.maxBytes) return { records, nextCursor: encodeCursor(cursor) };
			}
			if (rows.length < limit) break;
			limit = Math.min(READ_ROWS, Math.max(1, Math.floor((input.maxBytes - bytes) / largest) + 1));
		}
		cursor = { ...cursor, t: cursor.t + 1, k: null };
	}
	const sequence = await sequenceRows(db, new Set(copied));
	if (sequence.length > 0) records.push({ t: "sequence", rows: sequence });
	for (const name of copied) {
		if (!isVirtual(byName.get(name)?.sql ?? "")) continue;
		const config = await db.all(`SELECT k, v FROM ${quote(`${name}_config`)} WHERE k != 'version' ORDER BY k`);
		if (config.length > 0) {
			records.push({
				t: "fts_config",
				table: name,
				rows: config.map((row) => [String(row.k), encodeValue(row.v)]),
			});
		}
	}
	const counts: Record<string, number> = {};
	for (const name of copied) counts[name] = cursor.n[name] ?? 0;
	records.push({ t: "end", tables: counts });
	return { records, nextCursor: null };
}

/** The AUTOINCREMENT counters of the copied tables. A store without an AUTOINCREMENT table has no `sqlite_sequence`. */
async function sequenceRows(db: SqlReader, copied: ReadonlySet<string>): Promise<[string, number][]> {
	const exists = await db.all("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'");
	if (exists.length === 0) return [];
	const rows = (await db.all("SELECT name, seq FROM sqlite_sequence ORDER BY name")) as { name: string; seq: number }[];
	return rows.filter((row) => copied.has(row.name)).map((row) => [row.name, Number(row.seq)]);
}

/** The schema version that a store keeps in its `meta` table, or 0 when it has none. */
export async function storedSchemaVersion(db: SqlReader): Promise<number> {
	const meta = await db.all("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'meta'");
	if (meta.length === 0) return 0;
	const row = (await db.all("SELECT value FROM meta WHERE key = 'schema_version'"))[0];
	return Number(row?.value ?? 0);
}

import { VERSION_LIMITS } from "@asterra/contracts";
import { newId } from "../platform/index.ts";
import type { AttachmentRow, DocumentAuthor } from "./document.ts";

// The version history of a doc or a sheet. The object makes a version just before a change: the content that the change
// replaces. No timer makes one, because the current content is always in the object. The object does not read the
// content here, so a doc and a sheet have the same history.
//
// An image that only versions use goes to `kept_attachments`. The reads of the doc do not look there: a viewer must not
// get an image that somebody deleted, and such an image does not count in the limit of a doc.

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** The days in which the last version of each day stays, and then the last version of each week. */
const DAILY_DAYS = 30;
const WEEKLY_DAYS = 365;
/** The longest time between two looks at the versions, so a new setting reaches each document. */
const THIN_MS = 7 * DAY_MS;

/** The content that a change replaces. */
export interface ReplacedContent {
	revision: number;
	modifiedAt: number;
	/** The JSON of the content. The object asks for it only when it makes a version. */
	content: () => string;
	/** The ids of the attachments that the content uses. */
	attachments: () => Iterable<string>;
}

/** A version, without its content. */
export interface VersionRecord {
	id: string;
	revision: number;
	modifiedAt: number;
	replacedAt: number;
	authors: DocumentAuthor[];
	moreAuthors: number;
	size: number;
	/** Why the object made the version, or null for the start of a new group of changes. */
	reason: VersionReason | null;
	name: string | null;
}

/**
 * `restore`: a restore replaced the content. `agent`: the first change of an agent after a person replaced it. `manual`:
 * somebody made the version.
 */
export type VersionReason = "restore" | "agent" | "manual";

/** Why the object refuses a name. */
export type NameRefusal = "names" | "images";

interface VersionRow extends Record<string, SqlStorageValue> {
	revision: number;
	id: string;
	modified_at: number;
	replaced_at: number;
	authors: string;
	more_authors: number;
	size: number;
	reason: string | null;
	name: string | null;
}

interface StateRow extends Record<string, SqlStorageValue> {
	started_at: number | null;
	authors: string;
	last_kind: string | null;
	thin_at: number | null;
}

const COLUMNS = "revision, id, modified_at, replaced_at, authors, more_authors, size, reason, name";

function toVersion(row: VersionRow): VersionRecord {
	return {
		id: row.id,
		revision: row.revision,
		modifiedAt: row.modified_at,
		replacedAt: row.replaced_at,
		authors: JSON.parse(row.authors) as DocumentAuthor[],
		moreAuthors: row.more_authors,
		size: row.size,
		reason: row.reason as VersionReason | null,
		name: row.name,
	};
}

/** What the limits read of a version. */
export interface AgedVersion {
	revision: number;
	replacedAt: number;
	size: number;
	reason: VersionReason | null;
}

/** From this time and before, a version is too old for the setting. */
function oldest(now: number, maxDays: number | null): number {
	return maxDays === null ? Number.NEGATIVE_INFINITY : now - maxDays * DAY_MS;
}

/**
 * The versions of the last 24 hours that stay. Those with a reason each have a small part of the group, so an editor cannot
 * remove the other versions with many restores, with the changes of an agent, or with names that come and go.
 */
function recentThatStay<T extends AgedVersion>(versions: T[]): T[] {
	const of = (reason: VersionReason | null) => versions.filter((version) => version.reason === reason);
	const special = [
		...fitting(of("restore"), VERSION_LIMITS.restores, VERSION_LIMITS.restoreBytes),
		...fitting(of("agent"), VERSION_LIMITS.agents, VERSION_LIMITS.agentBytes),
		...fitting(of("manual"), VERSION_LIMITS.manual, VERSION_LIMITS.manualBytes),
	];
	const others = fitting(
		of(null),
		VERSION_LIMITS.recent - special.length,
		VERSION_LIMITS.recentBytes - special.reduce((sum, version) => sum + version.size, 0),
	);
	const stays = new Set([...special, ...others]);
	return versions.filter((version) => stays.has(version));
}

/** The newest versions that fit in a group. */
function fitting<T extends AgedVersion>(versions: T[], count: number, bytes: number): T[] {
	let left = bytes;
	const end = versions.findIndex((version, index) => {
		left -= version.size;
		return index >= count || left < 0;
	});
	return end < 0 ? versions : versions.slice(0, end);
}

/**
 * The versions that stay, newest first in each group. `versions` is newest first. For 24 hours, each version stays. For
 * 30 days, the last version of each earlier day stays. After that, the last version of each week, and after 365 days the
 * last version of each month. Each group has its own limits, so many new versions do not remove an old one.
 */
export function keptVersions<T extends AgedVersion>(versions: readonly T[], now: number, maxDays: number | null) {
	const today = Math.floor(now / DAY_MS);
	const recent: T[] = [];
	const old: T[] = [];
	const seen = new Set<string>();
	for (const version of versions) {
		const day = Math.floor(version.replacedAt / DAY_MS);
		const date = new Date(version.replacedAt);
		const age = now - version.replacedAt;
		// The day 0 is a Thursday, and a week starts on Monday.
		const periods = {
			day: `d${day}`,
			week: `w${Math.floor((day + 3) / 7)}`,
			month: `m${date.getUTCFullYear()}-${date.getUTCMonth()}`,
		};
		const period = age <= DAILY_DAYS * DAY_MS ? "day" : age <= WEEKLY_DAYS * DAY_MS ? "week" : "month";
		const last = !seen.has(periods[period]);
		// Only a version that stays takes the place of its week and its month.
		if (last) for (const key of Object.values(periods)) seen.add(key);
		if (version.replacedAt <= oldest(now, maxDays)) continue;
		if (last && day < today) old.push(version);
		else if (age < DAY_MS) recent.push(version);
	}
	return {
		recent: recentThatStay(recent),
		old: fitting(old, VERSION_LIMITS.old, VERSION_LIMITS.oldBytes),
	};
}

export class DocVersions {
	private readonly sql: SqlStorage;
	/** True after this instance made the tables. */
	private ready = false;

	constructor(sql: SqlStorage) {
		this.sql = sql;
	}

	private exists(): boolean {
		return (
			this.sql.exec("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'versions'").toArray()
				.length > 0
		);
	}

	/** Forgets what the instance knows about the tables, after a restore or a delete replaced them. */
	reset(): void {
		this.ready = false;
	}

	private createTables(): void {
		if (this.ready) return;
		// The content is the last column, so a read of the others does not read it.
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS versions (
				revision INTEGER PRIMARY KEY,
				id TEXT NOT NULL,
				modified_at INTEGER NOT NULL,
				replaced_at INTEGER NOT NULL,
				authors TEXT NOT NULL,
				more_authors INTEGER NOT NULL,
				reason TEXT,
				name TEXT,
				size INTEGER NOT NULL,
				content TEXT NOT NULL
			)`,
		);
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS version_attachments (
				revision INTEGER NOT NULL,
				attachment_id TEXT NOT NULL,
				PRIMARY KEY (revision, attachment_id)
			) WITHOUT ROWID`,
		);
		// The attachments that only versions use. An attachment is here or in `attachments`, never in the two.
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS kept_attachments (
				id TEXT PRIMARY KEY,
				blob_key TEXT NOT NULL,
				size INTEGER NOT NULL,
				meta TEXT NOT NULL,
				created_at INTEGER NOT NULL
			) WITHOUT ROWID`,
		);
		// The changes after the last version: the time of the first one, the authors, and the kind of the last author.
		// `thin_at` is the time of the next look at the versions that are too old.
		this.sql.exec(
			`CREATE TABLE IF NOT EXISTS version_state (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				started_at INTEGER,
				authors TEXT NOT NULL,
				last_kind TEXT,
				thin_at INTEGER
			)`,
		);
		this.ready = true;
	}

	private state(): StateRow | null {
		return (
			this.sql
				.exec<StateRow>("SELECT started_at, authors, last_kind, thin_at FROM version_state WHERE id = 1")
				.toArray()[0] ?? null
		);
	}

	private putState(startedAt: number | null, authors: readonly DocumentAuthor[], lastKind: string | null): void {
		this.sql.exec(
			`INSERT INTO version_state (id, started_at, authors, last_kind) VALUES (1, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET started_at = excluded.started_at, authors = excluded.authors,
				last_kind = excluded.last_kind`,
			startedAt,
			JSON.stringify(authors),
			lastKind,
		);
	}

	/**
	 * In the transaction of a change, before the write: makes a version of the content that the change replaces, when the
	 * change starts a new group, when it is a restore, or when it is the first change of an agent after a person. It also
	 * records the author of the change.
	 */
	beforeChange(replaced: ReplacedContent, author: DocumentAuthor, at: number, restore: boolean): void {
		this.createTables();
		const state = this.state();
		const startedAt = state?.started_at ?? null;
		const known = state ? (JSON.parse(state.authors) as DocumentAuthor[]) : [];
		const beforeAgent =
			author.kind !== "human" &&
			state?.last_kind === "human" &&
			at - this.lastBeforeAgent() >= VERSION_LIMITS.agentMinutes * MINUTE_MS;
		const starts =
			restore ||
			beforeAgent ||
			// Nobody recorded the last changes: the first change after an upgrade, or after a restore from a backup.
			startedAt === null ||
			at - replaced.modifiedAt >= VERSION_LIMITS.idleMinutes * MINUTE_MS ||
			at - startedAt >= VERSION_LIMITS.groupMinutes * MINUTE_MS;
		if (starts) {
			// Revision 0 is the empty document that nobody wrote.
			if (replaced.revision > 0) this.add(replaced, known, at, restore ? "restore" : beforeAgent ? "agent" : null);
			this.putState(at, [author], author.kind);
			// An earlier time stays: many changes must not move the next look again and again.
			this.sql.exec("UPDATE version_state SET thin_at = MIN(COALESCE(thin_at, ?1), ?1) WHERE id = 1", at + DAY_MS);
			return;
		}
		const isNew = !known.some((entry) => entry.principal_id === author.principal_id);
		if (isNew || state?.last_kind !== author.kind) {
			this.putState(startedAt, isNew ? [...known, author] : known, author.kind);
		}
	}

	/** The time of the newest version from just before an agent. */
	private lastBeforeAgent(): number {
		const { at } = this.sql
			.exec<{ at: number | null }>("SELECT MAX(replaced_at) AS at FROM versions WHERE reason = 'agent'")
			.one();
		return at ?? Number.NEGATIVE_INFINITY;
	}

	private add(
		replaced: ReplacedContent,
		authors: readonly DocumentAuthor[],
		at: number,
		reason: VersionReason | null,
	): void {
		if (this.idAt(replaced.revision) === null) this.insert(replaced, authors, at, reason, null);
		// Somebody named this content before the change replaced it.
		else
			this.sql.exec(
				"UPDATE versions SET replaced_at = MAX(replaced_at, ?), reason = COALESCE(?, reason) WHERE revision = ?",
				at,
				reason,
				replaced.revision,
			);
		// The object does not know the setting here. The alarm deletes the versions that are too old for it.
		this.applyLimits(at, null);
	}

	private insert(
		replaced: ReplacedContent,
		authors: readonly DocumentAuthor[],
		at: number,
		reason: VersionReason | null,
		name: string | null,
	): void {
		const content = replaced.content();
		this.sql.exec(
			`INSERT INTO versions (${COLUMNS}, content) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			replaced.revision,
			newId("dvr"),
			replaced.modifiedAt,
			Math.max(at, replaced.modifiedAt),
			JSON.stringify(authors.slice(0, VERSION_LIMITS.authors)),
			Math.max(0, authors.length - VERSION_LIMITS.authors),
			new TextEncoder().encode(content).byteLength,
			reason,
			name,
			content,
		);
		this.sql.exec(
			"INSERT OR IGNORE INTO version_attachments (revision, attachment_id) SELECT ?, value FROM json_each(?)",
			replaced.revision,
			JSON.stringify([...replaced.attachments()]),
		);
	}

	/**
	 * In a transaction: makes a version of the current content, with a name. When the content is a version already, that
	 * version gets the name. The authors after it start again.
	 */
	create(current: ReplacedContent, name: string, at: number): { id: string; created: boolean } | NameRefusal {
		this.createTables();
		const existing = this.idAt(current.revision);
		const refusal = this.refusalOfName(current.revision, current.attachments());
		if (refusal) return refusal;
		if (existing !== null) {
			this.sql.exec("UPDATE versions SET name = ? WHERE revision = ?", name, current.revision);
			return { id: existing, created: false };
		}
		const state = this.state();
		this.insert(current, state ? (JSON.parse(state.authors) as DocumentAuthor[]) : [], at, "manual", name);
		// The next change starts a new group.
		this.putState(null, [], state?.last_kind ?? null);
		return { id: this.idAt(current.revision) as string, created: true };
	}

	/**
	 * In a transaction: gives a version a name, or removes it with null. A version without its name follows the limits
	 * again. `deleted` has the ids of all versions that go away with the name. A dry run changes nothing.
	 */
	rename(
		version: VersionRecord,
		name: string | null,
		now: number,
		maxDays: number | null,
		dryRun: boolean,
	): { deleted: string[] } | NameRefusal {
		if (name !== null) {
			const images = this.sql
				.exec<{ id: string }>(
					"SELECT attachment_id AS id FROM version_attachments WHERE revision = ?",
					version.revision,
				)
				.toArray();
			const refusal = this.refusalOfName(
				version.revision,
				images.map((image) => image.id),
			);
			if (refusal) return refusal;
			if (!dryRun) this.sql.exec("UPDATE versions SET name = ? WHERE revision = ?", name, version.revision);
			return { deleted: [] };
		}
		if (version.name === null) return { deleted: [] };
		// A version that was too old before the call is not in the list of versions, so it is not in the answer.
		const deleted = this.overLimits(now, maxDays, version.revision)
			.leave.filter(({ revision, replacedAt }) => revision === version.revision || replacedAt > oldest(now, maxDays))
			.map(({ id }) => id);
		if (!dryRun) {
			this.sql.exec("UPDATE versions SET name = NULL WHERE revision = ?", version.revision);
			this.applyLimits(now, maxDays);
			if (!this.state()) this.putState(null, [], null);
			this.sql.exec("UPDATE version_state SET thin_at = MIN(COALESCE(thin_at, ?1), ?1) WHERE id = 1", now + DAY_MS);
		}
		return { deleted };
	}

	/** Why the version of a revision cannot have a name, or null when it can. */
	private refusalOfName(revision: number, attachments: Iterable<string>): NameRefusal | null {
		const { n } = this.sql
			.exec<{ n: number }>("SELECT COUNT(*) AS n FROM versions WHERE name IS NOT NULL AND revision != ?", revision)
			.one();
		if (n >= VERSION_LIMITS.named) return "names";
		const images = this.sql
			.exec<{ id: string }>(
				`SELECT DISTINCT attachment_id AS id FROM version_attachments
				WHERE revision IN (SELECT revision FROM versions WHERE name IS NOT NULL AND revision != ?)`,
				revision,
			)
			.toArray()
			.map((row) => row.id);
		return new Set([...images, ...attachments]).size > VERSION_LIMITS.images ? "images" : null;
	}

	/** An older release wrote the content: nobody knows the authors of the last changes. */
	forgetAuthors(): void {
		if (!this.exists()) return;
		this.createTables();
		this.sql.exec("UPDATE version_state SET started_at = NULL, authors = '[]', last_kind = NULL WHERE id = 1");
	}

	/** The time of the next look at the versions, or null when no version can go away. */
	nextThin(): number | null {
		if (!this.exists()) return null;
		if (this.sql.exec("SELECT 1 AS found FROM versions WHERE name IS NULL LIMIT 1").toArray().length === 0) return null;
		this.createTables();
		// A restore from a backup brings versions without a time.
		return this.state()?.thin_at ?? 0;
	}

	/** In a transaction, from the alarm: deletes the versions that are too old, and sets the time of the next look. */
	thin(now: number, maxDays: number | null): void {
		this.createTables();
		const { recent } = this.applyLimits(now, maxDays);
		if (!this.state()) this.putState(null, [], null);
		// The versions of the last 24 hours need the next look sooner.
		this.sql.exec("UPDATE version_state SET thin_at = ? WHERE id = 1", now + (recent.length > 0 ? DAY_MS : THIN_MS));
	}

	private applyLimits(now: number, maxDays: number | null) {
		const { groups, leave } = this.overLimits(now, maxDays);
		this.remove(leave.map((version) => version.revision));
		return groups;
	}

	/**
	 * The versions without a name in their groups, and those that are over the limits. The version of
	 * `unnamed` counts as a version without a name.
	 */
	private overLimits(now: number, maxDays: number | null, unnamed = -1) {
		const all = this.sql
			.exec<VersionRow>(
				`SELECT ${COLUMNS} FROM versions WHERE name IS NULL OR revision = ? ORDER BY revision DESC`,
				unnamed,
			)
			.toArray()
			.map(toVersion);
		const groups = keptVersions(all, now, maxDays);
		// Over the limit of the images, the oldest recent version goes first, and then the oldest old version.
		const stays = new Set(this.withImages([...groups.old, ...groups.recent]).map((version) => version.revision));
		const leave = all.filter((version) => !stays.has(version.revision));
		return { groups, leave };
	}

	/** The versions whose images are in the limit. The first ones of the list stay. */
	private withImages(versions: VersionRecord[]): VersionRecord[] {
		// Only the images that the content does not use count.
		const links = this.sql
			.exec<{ revision: number; attachment_id: string }>(
				`SELECT revision, attachment_id FROM version_attachments
				WHERE attachment_id NOT IN (SELECT id FROM attachments WHERE unused_since IS NULL)`,
			)
			.toArray();
		if (links.length <= VERSION_LIMITS.images) return versions;
		const images = new Map<number, string[]>();
		for (const { revision, attachment_id } of links) {
			images.set(revision, [...(images.get(revision) ?? []), attachment_id]);
		}
		const used = new Set<string>();
		return versions.filter(({ revision }) => {
			const next = (images.get(revision) ?? []).filter((id) => !used.has(id));
			if (used.size + next.length > VERSION_LIMITS.images) return false;
			for (const id of next) used.add(id);
			return true;
		});
	}

	/** In a transaction: deletes versions, and gives the sweep the attachments that nothing uses after that. */
	private remove(revisions: readonly number[]): void {
		if (revisions.length === 0) return;
		const list = JSON.stringify(revisions);
		for (const table of ["versions", "version_attachments"]) {
			this.sql.exec(`DELETE FROM ${table} WHERE revision IN (SELECT value FROM json_each(?))`, list);
		}
		const unused = "id NOT IN (SELECT attachment_id FROM version_attachments)";
		this.sql.exec(
			`INSERT OR IGNORE INTO attachment_deletes (blob_key) SELECT blob_key FROM kept_attachments WHERE ${unused}`,
		);
		this.sql.exec(`DELETE FROM kept_attachments WHERE ${unused}`);
	}

	/**
	 * In a transaction, before the sweep of `attachments`: moves each attachment that the content did not use from `before`
	 * on, and that a version uses, to `kept_attachments`.
	 */
	keepAttachments(before: number): void {
		if (!this.exists()) return;
		this.createTables();
		const held = `unused_since IS NOT NULL AND unused_since <= ${Math.floor(before)}
			AND id IN (SELECT attachment_id FROM version_attachments)`;
		this.sql.exec(
			`INSERT OR REPLACE INTO kept_attachments (id, blob_key, size, meta, created_at)
			SELECT id, blob_key, size, meta, created_at FROM attachments WHERE ${held}`,
		);
		this.sql.exec(`DELETE FROM attachments WHERE ${held}`);
	}

	/** In a transaction: puts a kept attachment back in `attachments`. Returns false when no version keeps it. */
	bringBack(id: string, unusedSince: number | null): boolean {
		if (!this.exists()) return false;
		this.createTables();
		const { rowsWritten } = this.sql.exec(
			`INSERT INTO attachments (id, blob_key, size, meta, created_at, unused_since)
			SELECT id, blob_key, size, meta, created_at, ? FROM kept_attachments WHERE id = ?`,
			unusedSince,
			id,
		);
		if (rowsWritten === 0) return false;
		this.sql.exec("DELETE FROM kept_attachments WHERE id = ?", id);
		return true;
	}

	/** The ids of the attachments that only versions use. */
	keptIds(): string[] {
		if (!this.exists()) return [];
		this.createTables();
		return this.sql
			.exec<{ id: string }>("SELECT id FROM kept_attachments")
			.toArray()
			.map((row) => row.id);
	}

	/** The id of the version of a revision, or null. */
	idAt(revision: number): string | null {
		return (
			this.sql.exec<{ id: string }>("SELECT id FROM versions WHERE revision = ?", revision).toArray()[0]?.id ?? null
		);
	}

	/**
	 * The versions, newest first. A version without a name that is too old for the setting is not there, also before the
	 * alarm.
	 */
	list(now: number, maxDays: number | null): VersionRecord[] {
		if (!this.exists()) return [];
		return this.sql
			.exec<VersionRow>(`SELECT ${COLUMNS} FROM versions ORDER BY revision DESC`)
			.toArray()
			.map(toVersion)
			.filter((version) => version.name !== null || version.replacedAt > oldest(now, maxDays));
	}

	/** One version, or null when the document does not have it, or it is too old for the setting. */
	find(id: string, now: number, maxDays: number | null): VersionRecord | null {
		return this.list(now, maxDays).find((version) => version.id === id) ?? null;
	}

	content(version: VersionRecord): string {
		return this.sql.exec<{ content: string }>("SELECT content FROM versions WHERE revision = ?", version.revision).one()
			.content;
	}

	/** The attachments of a version that the document still has, oldest first. */
	attachments(version: VersionRecord): AttachmentRow[] {
		return this.sql
			.exec<AttachmentRow>(
				`SELECT a.* FROM (
					SELECT id, blob_key, size, meta, created_at, unused_since FROM attachments
					UNION ALL SELECT id, blob_key, size, meta, created_at, NULL FROM kept_attachments
				) a JOIN version_attachments v ON v.attachment_id = a.id WHERE v.revision = ? ORDER BY a.created_at, a.id`,
				version.revision,
			)
			.toArray();
	}

	/** In a transaction: deletes the versions with these ids. Returns the ids that the document had. */
	delete(ids: readonly string[], dryRun: boolean): string[] {
		const wanted = new Set(ids);
		const found = this.list(0, null).filter((version) => wanted.has(version.id));
		if (!dryRun) this.remove(found.map((version) => version.revision));
		return found.map((version) => version.id);
	}
}

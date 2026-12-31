import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
	ALL_SCOPES,
	type InputOf,
	LIVE_RESTORE_KINDS,
	type OutputOf,
	type RebuildCommitResult,
	type RebuildStatus,
} from "@asterra/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DIRECTORY_COMPARED_TABLES, DIRECTORY_RESTORE_ORDER } from "../src/archive/directory-tables.ts";
import { DIRECTORY_BACKUP_TABLES, KINDS } from "../src/archive/index.ts";
import * as dock from "../src/index.ts";
import {
	type Actor,
	api,
	base64,
	drainOutbox,
	fromBase64,
	ORIGIN,
	PASSWORD,
	request,
	SETUP_TOKEN,
	seedOrg,
	sessionApi,
	signIn,
} from "./helpers.ts";

// The rebuild of a lost instance: the CLI copies a whole instance with the backup operations, and puts it back into
// a new, empty instance through the routes of the setup token. Here the "new instance" is the same Worker after its
// D1 directory, its Durable Objects and its blobs are emptied.

type Record_ = { t: string; [key: string]: unknown };
type Kind = InputOf<"backups.export_object">["kind"];
interface ObjectFile {
	kind: Kind;
	id: string;
	driveId?: string;
	records: Record_[];
}
interface Snapshot {
	id: string;
	instance: OutputOf<"backups.get_instance">;
	directory: Record_[];
	objects: ObjectFile[];
	blobs: Map<string, string>;
	directoryBlobs: string[];
}

let owner: Actor;
let ada: Actor;
let bot: Actor;
/** A token of Ada without the backup scopes: the commit of a rebuild revokes each token with `backups.restore`. */
let reader: ReturnType<typeof api>;

beforeEach(async () => {
	// The tests of a file share the directory, so the state of a rebuild of an earlier test goes first.
	const { results } = await env.DIRECTORY.prepare(
		"SELECT name FROM sqlite_master WHERE type = 'table' AND (name = '__backup_state' OR name LIKE '\\_\\_restore\\_%' ESCAPE '\\')",
	).all<{ name: string }>();
	for (const { name } of results) await env.DIRECTORY.prepare(`DROP TABLE "${name}"`).run();
	({ owner, ada, bot } = await seedOrg());
	const { api_key } = await ada.call("account.create_api_key", {
		label: "Reader",
		scopes: ALL_SCOPES.filter((scope) => !scope.startsWith("backups.")),
	});
	reader = api(api_key.secret);
});

async function exportAll(kind: Kind, id: string): Promise<Record_[]> {
	const records: Record_[] = [];
	let cursor: string | undefined;
	do {
		const page = await owner.call("backups.export_object", {
			kind,
			id,
			max_bytes: 64 * 1024,
			...(cursor ? { cursor } : {}),
		});
		records.push(...(page.records as Record_[]));
		cursor = page.next_cursor ?? undefined;
	} while (cursor);
	return records;
}

/** Copies the whole instance, as `asterra backup` does. */
async function takeSnapshot(): Promise<Snapshot> {
	const listed: OutputOf<"backups.list_objects">["objects"] = [];
	let cursor: string | undefined;
	do {
		const page = await owner.call("backups.list_objects", cursor ? { cursor } : {});
		listed.push(...page.objects);
		cursor = page.next_cursor ?? undefined;
	} while (cursor);
	for (const drive of listed.filter((object) => object.has_children)) {
		listed.push(...(await owner.call("backups.list_objects", { parent: `drive:${drive.id}` })).objects);
	}
	const snapshot: Snapshot = {
		id: "20261206T000000Z",
		instance: await owner.call("backups.get_instance"),
		directory: [],
		objects: [],
		blobs: new Map(),
		directoryBlobs: [],
	};
	for (const object of listed) {
		const records = await exportAll(object.kind, object.id);
		if (object.kind === "directory") snapshot.directory = records;
		else {
			snapshot.objects.push({
				kind: object.kind,
				id: object.id,
				...(object.parent ? { driveId: object.parent.slice("drive:".length) } : {}),
				records,
			});
		}
		for (const prefix of object.blob_prefixes) {
			for (const blob of (await owner.call("backups.list_blobs", { prefix })).blobs) {
				snapshot.blobs.set(blob.key, (await owner.call("backups.read_blob", { key: blob.key })).content_base64);
				if (object.kind === "directory") snapshot.directoryBlobs.push(blob.key);
			}
		}
	}
	return snapshot;
}

/** Empties the instance: a new install of the same release, with no owner. */
async function loseInstance(snapshot: Snapshot): Promise<void> {
	const db = env.DIRECTORY;
	await db.batch([
		db.prepare("PRAGMA defer_foreign_keys = ON"),
		...["sessions", "sign_in_codes", "oauth_requests"].map((table) => db.prepare(`DELETE FROM ${table}`)),
		...[...DIRECTORY_RESTORE_ORDER].reverse().map((table) => db.prepare(`DELETE FROM ${table}`)),
	]);
	for (const object of snapshot.objects) {
		const stub = stubOf(object.kind, object.id);
		// The object starts again with no state in memory, as a new object of a new install.
		await runInDurableObject(stub as never, async (_i, state: DurableObjectState) => {
			await state.storage.deleteAlarm();
			await state.storage.deleteAll();
			state.abort("lost");
		}).catch(() => {});
	}
	for (const key of snapshot.blobs.keys()) await env.BLOBS.delete(key);
}

function stubOf(kind: Kind, id: string) {
	const namespace = {
		mailbox: env.MAILBOX,
		drive: env.DRIVE_SPACE,
		document: env.DOCUMENT,
		calendar: env.CALENDAR,
		principal: env.PRINCIPAL,
		chat_room: env.CHAT_ROOM,
	}[kind as Exclude<Kind, "directory">] as DurableObjectNamespace;
	return namespace.get(namespace.idFromName(id));
}

/** A call to a route of the rebuild with the setup token, as the CLI makes it. */
async function setupCall<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
	const res = await request(path, {
		method,
		headers: { authorization: `Bearer ${SETUP_TOKEN}`, "content-type": "application/json", ...headers },
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	});
	const json = (await res.json()) as T & { code?: string; detail?: string };
	return { status: res.status, body: json };
}

async function ok<T>(method: string, path: string, body?: unknown): Promise<T> {
	const { status, body: json } = await setupCall<T>(method, path, body);
	if (status !== 200) throw new Error(`${method} ${path}: ${status} ${JSON.stringify(json)}`);
	return json;
}

/** Starts an object and sends its rows. Returns the restore id, or null when the object is already restored. */
async function stage(snapshot: Snapshot, kind: Kind, id: string, records: Record_[], driveId?: string) {
	const header = records.find((record) => record.t === "header") as Record_ & { schema_version: number };
	const ddl = records.find((record) => record.t === "ddl") as Record_ & { items: unknown[] };
	const begun = await ok<{ restore_id: string; already_restored: boolean }>("POST", "/auth/setup/rebuild/objects", {
		kind,
		id,
		snapshot_id: snapshot.id,
		source: `${snapshot.id}:${kind}:${id}`,
		schema_version: header.schema_version,
		ddl: ddl.items,
		...(driveId ? { drive_id: driveId } : {}),
		...(kind === "directory" ? { d1_migrations: snapshot.instance.d1_migrations } : {}),
	});
	if (begun.already_restored) return null;
	const rest = records.filter((record) => record.t !== "header" && record.t !== "ddl");
	for (let i = 0, seq = 1; i < rest.length; i += 5, seq++) {
		await ok("POST", `/auth/setup/rebuild/objects/${begun.restore_id}/rows`, {
			kind,
			id,
			seq,
			records: rest.slice(i, i + 5),
		});
	}
	return begun.restore_id;
}

async function writeBlobs(snapshot: Snapshot, keys: Iterable<string>) {
	for (const key of keys) {
		await ok("POST", "/auth/setup/rebuild/blobs", { key, content_base64: snapshot.blobs.get(key) });
	}
}

/** Puts each object back, then the directory last, as `asterra restore --instance` does. */
async function rebuildObjects(snapshot: Snapshot) {
	const ordered = [...snapshot.objects].sort((a, b) => Number(a.kind === "document") - Number(b.kind === "document"));
	for (const object of ordered) {
		const prefixes = KINDS[object.kind].blobPrefixes(object.id);
		await writeBlobs(
			snapshot,
			[...snapshot.blobs.keys()].filter((key) => prefixes.some((prefix) => key.startsWith(prefix))),
		);
		const restoreId = await stage(snapshot, object.kind, object.id, object.records, object.driveId);
		if (restoreId === null) continue;
		await ok("POST", `/auth/setup/rebuild/objects/${restoreId}/commit`, {
			kind: object.kind,
			id: object.id,
			...(object.driveId ? { drive_id: object.driveId } : {}),
		});
	}
}

async function commitDirectory(snapshot: Snapshot, restoreId: string, extra: Record<string, unknown> = {}) {
	return await setupCall<RebuildCommitResult>("POST", `/auth/setup/rebuild/objects/${restoreId}/commit`, {
		kind: "directory",
		id: "directory",
		encryption_key_id: snapshot.instance.encryption_key_id,
		...extra,
	});
}

async function rebuild(snapshot: Snapshot): Promise<RebuildCommitResult> {
	const directoryId = (await stage(snapshot, "directory", "directory", snapshot.directory)) as string;
	await rebuildObjects(snapshot);
	await writeBlobs(snapshot, snapshot.directoryBlobs);
	const { status, body } = await commitDirectory(snapshot, directoryId);
	if (status !== 200) throw new Error(`commit: ${status} ${JSON.stringify(body)}`);
	return body;
}

// Each test backs up and restores a whole instance. On a busy CI runner one test takes more than the default 5 seconds.
describe("the rebuild of a lost instance", { timeout: 30_000 }, () => {
	it("puts the whole instance back into an empty install, and makes it live with the commit of the directory", async () => {
		await owner.call("mail.send", { to: ["ada@dock.test"], subject: "Budget", text: "The numbers for Q1" });
		await drainOutbox(owner.id);
		const file = (
			await ada.call("drive.upload_file", {
				name: "notes.txt",
				mime_type: "text/plain",
				content_base64: base64("the first notes"),
			})
		).item;
		const doc = await ada.call("docs.create", { name: "Plan", markdown: "# Plan\n\nShip it.\n" });
		await ada.call("calendar.create_event", {
			title: "Standup",
			when: { kind: "timed", start: "2027-03-01T14:00:00Z", end: "2027-03-01T15:00:00Z", time_zone: "UTC" },
		} as InputOf<"calendar.create_event">);
		const { room } = await ada.call("chat.create_room", { kind: "public", name: "general", member_ids: [owner.id] });
		await ada.call("chat.post_message", { room_id: room.id, text: "Hello from the old instance" });
		const team = await owner.call("directory.create_team_mailbox", {
			display_name: "Support",
			address: "support@dock.test",
			member_ids: [ada.id],
		});
		const access = { everyone_scopes: ["mail.read" as const], open_to_agents: true, open_to_service_accounts: true };
		await owner.call("directory.set_team_mailbox_access", { mailbox_id: team.team_mailbox.id, ...access });
		const shared = await owner.call("drive.create_shared_drive", {
			name: "Finance",
			members: [{ principal_id: ada.id, role: "manager" }],
		});
		const cookie = await signIn("ada@dock.test");
		// A setting of the organization in a table of its own: the backup rule copies it.
		await owner.call("directory.update_offline_settings", { offline: "app" });
		await owner.call("versions.update_settings", { max_days: 30 });
		await owner.call("comments.update_settings", { agents_accept: true });
		await ada.call("directory.update_agent_suggestions", { principal_id: bot.id, accept: "off" });
		await owner.call("directory.update_service_settings", { meet: false });
		await owner.call("directory.update_sign_in_settings", { passkey_starts_per_minute: 7 });
		await env.DIRECTORY.prepare(
			`INSERT INTO passkeys (id, principal_id, credential_id, public_key, algorithm, name, created_at, kind)
			VALUES ('pky_old', ?, 'credential', 'key', -7, 'Laptop', '2026-01-01T00:00:00.000Z', 'security_key')`,
		)
			.bind(owner.id)
			.run();

		const snapshot = await takeSnapshot();
		// An export of the directory that did not end: its snapshot is of the old instance.
		const unfinished = await owner.call("backups.export_object", {
			kind: "directory",
			id: "directory",
			max_bytes: 4096,
		});
		expect(unfinished.next_cursor).toMatch(/^x:/);
		await loseInstance(snapshot);
		expect((await request("/api/v1/mail/threads", { headers: { authorization: `Bearer ${ada.key}` } })).status).toBe(
			401,
		);

		const status = await ok<RebuildStatus>("GET", "/auth/setup/rebuild");
		expect(status.directory).toBe("empty");
		expect(status.encryption_key_id).toBe(snapshot.instance.encryption_key_id);
		expect(status.kinds.find((kind) => kind.kind === "principal")?.restore).toBe("instance");

		// The objects commit before the directory. Until the directory is live, their alarms do no work.
		const directoryId = (await stage(snapshot, "directory", "directory", snapshot.directory)) as string;
		await rebuildObjects(snapshot);
		await writeBlobs(snapshot, snapshot.directoryBlobs);
		const mailbox = stubOf("mailbox", ada.id);
		const held = await runInDurableObject(mailbox as never, async (_i, state: DurableObjectState) => ({
			alarm: await state.storage.getAlarm(),
			hold: state.storage.sql.exec("SELECT value FROM __backup_state WHERE key = 'hold'").one().value,
		}));
		expect(held).toEqual({ alarm: expect.any(Number), hold: snapshot.id });
		await runDurableObjectAlarm(mailbox);
		expect(
			await runInDurableObject(
				mailbox as never,
				(_i, state: DurableObjectState) =>
					state.storage.sql.exec("SELECT value FROM __backup_state WHERE key = 'hold'").one().value,
			),
		).toBe(snapshot.id);
		expect((await ok<RebuildStatus>("GET", "/auth/setup/rebuild")).rebuild?.state).toBe("staging");

		const exportTables = "SELECT name FROM sqlite_master WHERE name IN ('__backup_export', '__backup_export_rows')";
		expect((await env.DIRECTORY.prepare(exportTables).all()).results).toHaveLength(2);
		const { status: committed, body: commit } = await commitDirectory(snapshot, directoryId);
		expect(committed).toBe(200);
		// The snapshot of the old directory is not the live directory, so the go-live drops it.
		expect((await env.DIRECTORY.prepare(exportTables).all()).results).toEqual([]);
		expect(commit.already_committed).toBe(false);
		expect(commit.revoked_tokens).toBeGreaterThan(0);
		expect(commit.cleared_two_step).toBe(0);
		expect(commit.tables.principals).toBe(3);
		expect(await env.DIRECTORY.prepare("SELECT max_days FROM version_settings").all()).toMatchObject({
			results: [{ max_days: 30 }],
		});
		expect(await env.DIRECTORY.prepare("SELECT agents_accept FROM comment_settings").all()).toMatchObject({
			results: [{ agents_accept: 1 }],
		});
		const own = env.DIRECTORY.prepare("SELECT accept_suggestions FROM principals WHERE id = ?");
		expect(await own.bind(bot.id).first("accept_suggestions")).toBe(0);
		expect(await env.DIRECTORY.prepare("SELECT offline FROM offline_settings").all()).toMatchObject({
			results: [{ offline: "app" }],
		});
		expect(await env.DIRECTORY.prepare("SELECT mail, meet FROM service_settings").all()).toMatchObject({
			results: [{ mail: 1, meet: 0 }],
		});
		expect(await env.DIRECTORY.prepare("SELECT passkey_starts_per_minute FROM sign_in_settings").all()).toMatchObject({
			results: [{ passkey_starts_per_minute: 7 }],
		});
		expect(await env.DIRECTORY.prepare("SELECT principal_id, public_key, kind FROM passkeys").all()).toMatchObject({
			results: [{ principal_id: owner.id, public_key: "key", kind: "security_key" }],
		});
		const again = await commitDirectory(snapshot, directoryId);
		expect(again.body).toMatchObject({ already_committed: true, revoked_tokens: commit.revoked_tokens });
		expect((await ok<RebuildStatus>("GET", "/auth/setup/rebuild")).rebuild).toMatchObject({
			snapshot_id: snapshot.id,
			state: "committed",
		});

		// The hold ends at the next alarm, once the directory of the same snapshot is live.
		await runDurableObjectAlarm(mailbox);
		expect(
			await runInDurableObject(
				mailbox as never,
				(_i, state: DurableObjectState) =>
					state.storage.sql.exec("SELECT value FROM __backup_state WHERE key = 'hold'").one().value,
			),
		).toBe("");

		// The API tokens of the snapshot work, but not a token with backups.restore. The sessions are gone.
		expect((await reader("mail.list_threads", {})).threads.map((thread) => thread.subject)).toEqual(["Budget"]);
		expect(fromBase64((await reader("drive.download_file", { item_id: file.id })).content_base64)).toBe(
			"the first notes",
		);
		expect((await reader("docs.get", { item_id: doc.item.id })).markdown).toBe("# Plan\n\nShip it.\n");
		const events = await reader("calendar.list_events", {
			time_min: "2027-03-01T00:00:00Z",
			time_max: "2027-03-02T00:00:00Z",
		});
		expect(events.events.map((event) => event.title)).toEqual(["Standup"]);
		const messages = await reader("chat.list_messages", { room_id: room.id });
		expect(JSON.stringify(messages)).toContain("Hello from the old instance");
		expect((await reader("chat.list_rooms", {})).rooms.map((item) => item.id)).toContain(room.id);
		expect((await reader("directory.list_team_mailboxes", {})).team_mailboxes).toContainEqual(
			expect.objectContaining({ id: team.team_mailbox.id, ...access }),
		);
		expect(JSON.stringify(await reader("drive.list_shared_drives", {}))).toContain(shared.shared_drive.id);
		expect(
			(await request("/api/v1/backups/instance", { headers: { authorization: `Bearer ${owner.key}` } })).status,
		).toBe(401);
		expect((await bot.call("mail.list_threads", {})).threads).toEqual([]);
		await expect(sessionApi(cookie)("mail.list_threads", {})).rejects.toMatchObject({ status: 401 });
		expect(await signIn("ada@dock.test")).toBeTruthy();

		// After the commit, the instance is not empty: each rebuild route refuses.
		const late = await setupCall("POST", "/auth/setup/rebuild/objects", {
			kind: "directory",
			id: "directory",
			snapshot_id: snapshot.id,
			source: "x",
			schema_version: 0,
			ddl: [],
			d1_migrations: snapshot.instance.d1_migrations,
		});
		expect(late.status).toBe(409);
	});

	it("resumes a cut rebuild: an object with the source of its last commit changes nothing", async () => {
		await reader("docs.create", { name: "Plan", markdown: "# Plan\n" });
		// A snapshot keeps a deleted shared drive. A live restore refuses it, but a rebuild must resume past it.
		const { shared_drive: old } = await owner.call("drive.create_shared_drive", {
			name: "Old",
			members: [{ principal_id: owner.id, role: "manager" }],
		});
		await owner.call("drive.delete_shared_drive", { drive_id: old.id });
		const snapshot = await takeSnapshot();
		await loseInstance(snapshot);
		const directoryId = (await stage(snapshot, "directory", "directory", snapshot.directory)) as string;
		await rebuildObjects(snapshot);
		const first = snapshot.objects[0] as ObjectFile;
		// The second run starts the directory again, and skips each object.
		const again = (await stage(snapshot, "directory", "directory", snapshot.directory)) as string;
		expect(again).not.toBe(directoryId);
		expect(await stage(snapshot, first.kind, first.id, first.records, first.driveId)).toBeNull();
		const deleted = snapshot.objects.find((object) => object.id === old.id) as ObjectFile;
		expect(await stage(snapshot, "drive", old.id, deleted.records)).toBeNull();
		// The CLI sends a commit again when the answer of the first commit does not come back.
		const committed = await runInDurableObject(
			stubOf("drive", old.id) as never,
			async (_i, state: DurableObjectState) =>
				String(state.storage.sql.exec("SELECT value FROM __backup_state WHERE key = 'committed'").one().value),
		);
		const retry = await setupCall<{ already_committed?: boolean }>(
			"POST",
			`/auth/setup/rebuild/objects/${committed}/commit`,
			{ kind: "drive", id: old.id },
		);
		expect(retry.status).toBe(200);
		await writeBlobs(snapshot, snapshot.directoryBlobs);
		// The first start of the directory is not the current one now.
		expect((await commitDirectory(snapshot, directoryId)).status).toBe(409);
		// An object or a directory of a different snapshot cannot join the rebuild that started.
		const other = { ...snapshot, id: "20261205T000000Z" };
		const header = first.records.find((record) => record.t === "header") as Record_ & { schema_version: number };
		const ddl = first.records.find((record) => record.t === "ddl") as Record_ & { items: unknown[] };
		const mixed = await setupCall("POST", "/auth/setup/rebuild/objects", {
			kind: first.kind,
			id: first.id,
			snapshot_id: other.id,
			source: "y",
			schema_version: header.schema_version,
			ddl: ddl.items,
			...(first.driveId ? { drive_id: first.driveId } : {}),
		});
		expect(mixed.status).toBe(409);
		const directoryDdl = snapshot.directory.find((record) => record.t === "ddl") as Record_ & { items: unknown[] };
		const otherDirectory = await setupCall("POST", "/auth/setup/rebuild/objects", {
			kind: "directory",
			id: "directory",
			snapshot_id: other.id,
			source: "y",
			schema_version: 0,
			ddl: directoryDdl.items,
			d1_migrations: snapshot.instance.d1_migrations,
		});
		expect(otherDirectory.status).toBe(409);
		expect(otherDirectory.body.detail).toContain(`A rebuild from the snapshot ${snapshot.id} started`);
		expect((await commitDirectory(snapshot, again)).status).toBe(200);
		expect((await reader("drive.list_items", {})).items.map((item) => item.name)).toContain("Plan");
	});

	it("refuses a snapshot of different migrations, and a commit with a different ENCRYPTION_KEY", async () => {
		await env.DIRECTORY.prepare("UPDATE principals SET totp_secret = 'sealed' WHERE id = ?").bind(ada.id).run();
		const snapshot = await takeSnapshot();
		await loseInstance(snapshot);
		const header = snapshot.directory.find((record) => record.t === "header") as Record_ & { schema_version: number };
		const ddl = snapshot.directory.find((record) => record.t === "ddl") as Record_ & { items: unknown[] };
		const older = await setupCall("POST", "/auth/setup/rebuild/objects", {
			kind: "directory",
			id: "directory",
			snapshot_id: snapshot.id,
			source: "x",
			schema_version: header.schema_version,
			ddl: ddl.items,
			d1_migrations: snapshot.instance.d1_migrations.slice(0, -1),
		});
		expect(older.status).toBe(409);
		expect(older.body.detail).toContain("Install the release of the snapshot");

		const directoryId = (await stage(snapshot, "directory", "directory", snapshot.directory)) as string;
		await rebuildObjects(snapshot);
		const wrongKey = await commitDirectory(snapshot, directoryId, { encryption_key_id: "0000000000000000" });
		expect(wrongKey.status).toBe(409);
		expect(wrongKey.body.detail).toContain("--lost-encryption-key");
		expect((await ok<RebuildStatus>("GET", "/auth/setup/rebuild")).directory).toBe("empty");

		const lost = await commitDirectory(snapshot, directoryId, {
			encryption_key_id: "0000000000000000",
			lost_sealed_secrets: true,
		});
		expect(lost.status).toBe(200);
		expect(lost.body.cleared_two_step).toBe(1);
		const row = await env.DIRECTORY.prepare("SELECT totp_secret FROM principals WHERE id = ?")
			.bind(ada.id)
			.first<{ totp_secret: string | null }>();
		expect(row?.totp_secret).toBeNull();
	});

	it("drops a directory row that points to a row that is not in the snapshot, and refuses a cut directory", async () => {
		const snapshot = await takeSnapshot();
		await loseInstance(snapshot);
		const keys = snapshot.directory.find((record) => record.t === "rows" && record.table === "api_keys") as Record_ & {
			columns: string[];
			rows: unknown[][];
		};
		const orphan = [...(keys.rows[0] as unknown[])];
		orphan[keys.columns.indexOf("id")] = "key_orphan";
		orphan[keys.columns.indexOf("key_hash")] = "orphan-hash";
		orphan[keys.columns.indexOf("principal_id")] = "prn_gone";
		keys.rows.push(orphan);
		const end = snapshot.directory.find((record) => record.t === "end") as Record_ & { tables: Record<string, number> };
		end.tables.api_keys = (end.tables.api_keys ?? 0) + 1;

		const short = (await stage(snapshot, "directory", "directory", snapshot.directory.slice(0, -1))) as string;
		const missingEnd = await commitDirectory(snapshot, short);
		expect(missingEnd.status).toBe(400);
		expect(missingEnd.body.detail).toContain("no end record");
		// A table without its count, or without its schema, would become empty in the commit.
		const uncounted = structuredClone(snapshot.directory);
		delete (uncounted.find((record) => record.t === "end") as Record_ & { tables: Record<string, number> }).tables
			.mail_settings;
		const noCount = (await stage(snapshot, "directory", "directory", uncounted)) as string;
		const counted = await commitDirectory(snapshot, noCount);
		expect(counted.status).toBe(400);
		expect(counted.body.detail).toContain("no count of mail_settings");
		const header = snapshot.directory.find((record) => record.t === "header") as Record_ & { schema_version: number };
		const ddl = snapshot.directory.find((record) => record.t === "ddl") as Record_ & { items: { name: string }[] };
		const noTable = await setupCall("POST", "/auth/setup/rebuild/objects", {
			kind: "directory",
			id: "directory",
			snapshot_id: snapshot.id,
			source: "x",
			schema_version: header.schema_version,
			ddl: ddl.items.filter((item) => item.name !== "mail_settings"),
			d1_migrations: snapshot.instance.d1_migrations,
		});
		expect(noTable.status).toBe(400);
		expect(noTable.body.detail).toContain("no table mail_settings");

		// Before the commit, anybody can register an OAuth client and start an authorization. The commit drops both.
		const redirect = "http://localhost:33418/callback";
		const registered = await request("/oauth/register", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ client_name: "Early client", redirect_uris: [redirect] }),
		});
		const { client_id } = (await registered.json()) as { client_id: string };
		const params = new URLSearchParams({
			response_type: "code",
			client_id,
			redirect_uri: redirect,
			code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
			code_challenge_method: "S256",
			scope: "account.read",
			resource: `${ORIGIN}/mcp`,
		});
		await request(`/oauth/authorize?${params}`, { redirect: "manual" });
		expect(await env.DIRECTORY.prepare("SELECT 1 FROM oauth_requests").first()).not.toBeNull();

		// The lock of a reset that stopped would block the writes of the directory after the go-live.
		await env.DIRECTORY.prepare("UPDATE setup_lock SET token = 'stopped', expires_at = ? WHERE id = 1")
			.bind(Date.now() - 1000)
			.run();

		const result = await rebuild(snapshot);
		expect(await env.DIRECTORY.prepare("SELECT 1 FROM oauth_requests").first()).toBeNull();
		expect(await env.DIRECTORY.prepare("SELECT token FROM setup_lock WHERE id = 1").first("token")).toBeNull();
		expect(result.orphan_rows).toBe(1);
		expect(await env.DIRECTORY.prepare("SELECT 1 FROM api_keys WHERE id = 'key_orphan'").first()).toBeNull();
	});

	it("keeps the directory empty when the go-live fails or a reset holds setup, and stops when setup ran first", async () => {
		const snapshot = await takeSnapshot();
		await loseInstance(snapshot);
		// A second row of the same principal: the insert of the commit fails in the middle of its batch.
		const bad = structuredClone(snapshot.directory);
		const principals = bad.find((record) => record.t === "rows" && record.table === "principals") as Record_ & {
			columns: string[];
			rows: unknown[][];
		};
		const endAt = bad.findIndex((record) => record.t === "end");
		bad.splice(endAt, 0, { t: "rows", table: "principals", columns: principals.columns, rows: [principals.rows[0]] });
		(bad[endAt + 1] as Record_ & { tables: Record<string, number> }).tables.principals = principals.rows.length + 1;
		const badId = (await stage(snapshot, "directory", "directory", bad)) as string;
		await rebuildObjects(snapshot);
		expect((await commitDirectory(snapshot, badId)).status).toBe(500);
		const count = async (table: string) =>
			(await env.DIRECTORY.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n;
		expect([await count("principals"), await count("api_keys"), await count("addresses")]).toEqual([0, 0, 0]);
		expect((await ok<RebuildStatus>("GET", "/auth/setup/rebuild")).rebuild?.state).toBe("staging");
		const outside = await setupCall("POST", "/auth/setup/rebuild/blobs", { key: "drive/../x", content_base64: "" });
		expect(outside.status).toBe(400);

		// A reset of setup that holds the lock.
		const directoryId = (await stage(snapshot, "directory", "directory", snapshot.directory)) as string;
		await env.DIRECTORY.prepare("UPDATE setup_lock SET token = 'reset', expires_at = ? WHERE id = 1")
			.bind(Date.now() + 600_000)
			.run();
		const locked = await commitDirectory(snapshot, directoryId);
		expect(locked.status).toBe(409);
		expect(locked.body.detail).toContain("reset of setup");
		expect(await count("principals")).toBe(0);
		// The lock of a reset that stopped: after its time, it does not block the rebuild.
		await env.DIRECTORY.prepare("UPDATE setup_lock SET expires_at = ? WHERE id = 1")
			.bind(Date.now() - 1000)
			.run();
		expect((await setupCall("GET", "/auth/setup/rebuild/blobs?prefix=chat/emoji/")).status).toBe(200);
		await env.DIRECTORY.prepare("UPDATE setup_lock SET token = NULL, expires_at = 0 WHERE id = 1").run();

		// Somebody runs setup before the end of the rebuild. The rebuild stops, and the held objects do no work.
		const setup = await request("/auth/setup", {
			method: "POST",
			headers: { authorization: `Bearer ${SETUP_TOKEN}`, "content-type": "application/json", origin: ORIGIN },
			body: JSON.stringify({
				mail_domain: "dock.test",
				display_name: "Nia New",
				address: "nia@dock.test",
				password: PASSWORD,
			}),
		});
		expect(setup.status).toBe(201);
		expect((await commitDirectory(snapshot, directoryId)).status).toBe(409);
		const mailbox = stubOf("mailbox", ada.id);
		await runDurableObjectAlarm(mailbox);
		const after = await runInDurableObject(mailbox as never, async (_i, state: DurableObjectState) => ({
			alarm: await state.storage.getAlarm(),
			hold: state.storage.sql.exec("SELECT value FROM __backup_state WHERE key = 'hold'").one().value,
		}));
		expect(after).toEqual({ alarm: null, hold: snapshot.id });
	});

	it("refuses a trigger that the migrations of the class do not make", async () => {
		const snapshot = await takeSnapshot();
		await loseInstance(snapshot);
		const principal = snapshot.objects.find((object) => object.kind === "principal") as ObjectFile;
		const header = principal.records.find((record) => record.t === "header") as Record_ & { schema_version: number };
		const ddl = principal.records.find((record) => record.t === "ddl") as Record_ & {
			items: { type: string; sql: string }[];
		};
		const trigger = ddl.items.find((item) => item.type === "trigger");
		expect(trigger).toBeDefined();
		const changed = ddl.items.map((item) =>
			item === trigger ? { ...item, sql: item.sql.replace(/END\s*$/i, "DELETE FROM meta; END") } : item,
		);
		await stage(snapshot, "directory", "directory", snapshot.directory);
		const begin = await setupCall("POST", "/auth/setup/rebuild/objects", {
			kind: "principal",
			id: principal.id,
			snapshot_id: snapshot.id,
			source: "x",
			schema_version: header.schema_version,
			ddl: changed,
		});
		expect(begin.status).toBe(400);
		expect(begin.body.detail).toContain("a trigger that this release does not make");
	});

	it("does not send a scheduled Chat message that was due, and makes the rooms searchable again", async () => {
		const { room } = await reader("chat.create_room", { kind: "public", name: "plans" });
		await reader("chat.post_message", { room_id: room.id, text: "zebra crossing" });
		const due = new Date(Date.now() + 60_000).toISOString();
		await reader("chat.schedule_message", { room_id: room.id, text: "scheduled hello", send_at: due });
		const snapshot = await takeSnapshot();
		await loseInstance(snapshot);
		// The rebuild runs after the time of the message.
		const principal = snapshot.objects.find((object) => object.kind === "principal" && object.id === ada.id);
		const scheduled = principal?.records.find(
			(record) => record.t === "rows" && record.table === "chat_scheduled_messages",
		) as (Record_ & { columns: string[]; rows: unknown[][] }) | undefined;
		expect(scheduled).toBeDefined();
		for (const row of scheduled?.rows ?? []) row[scheduled?.columns.indexOf("send_at") as number] = Date.now() - 1000;
		// The room changed after the copy of the principal: the principal keeps the old name until the room sends it.
		const roomFile = snapshot.objects.find((object) => object.kind === "chat_room" && object.id === room.id);
		const roomRows = roomFile?.records.find((record) => record.t === "rows" && record.table === "room") as Record_ & {
			columns: string[];
			rows: unknown[][];
		};
		(roomRows.rows[0] as unknown[])[roomRows.columns.indexOf("name")] = "plans renamed";
		await rebuild(snapshot);
		const list = await reader("chat.list_scheduled_messages", { status: "failed" });
		expect(JSON.stringify(list)).toContain("restored from a backup");
		const messages = await reader("chat.list_messages", { room_id: room.id });
		expect(JSON.stringify(messages)).not.toContain("scheduled hello");
		// The search index of Chat is not in a backup. The restored room sends its messages to it again. Under load,
		// the alarm of the room can already run when the test calls it. So wait until no row for the index is left.
		const restored = stubOf("chat_room", room.id);
		await vi.waitFor(
			async () => {
				await runDurableObjectAlarm(restored);
				const waiting = await runInDurableObject(
					restored,
					(_instance, state) =>
						state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE target LIKE 'search:%'").one()
							.n,
				);
				if (waiting > 0) throw new Error(`${waiting} messages wait for the index`);
			},
			{ timeout: 5000, interval: 25 },
		);
		const search = await reader("chat.search_messages", { query: "zebra" });
		expect(JSON.stringify(search)).toContain("zebra crossing");
		const rooms = await reader("chat.list_rooms", {});
		expect(rooms.rooms.find((item) => item.id === room.id)?.name).toBe("plans renamed");
	});
});

describe("who can call the rebuild routes", () => {
	it("needs the setup token, refuses a browser, and refuses an instance with accounts", async () => {
		const begin = { kind: "directory", id: "directory", snapshot_id: "s", source: "s", schema_version: 0, ddl: [] };
		const none = await request("/auth/setup/rebuild/objects", { method: "POST", body: JSON.stringify(begin) });
		expect(none.status).toBe(401);
		const wrong = await request("/auth/setup/rebuild", { headers: { authorization: "Bearer not-the-token" } });
		expect(wrong.status).toBe(401);
		const owners = await request("/auth/setup/rebuild", { headers: { authorization: `Bearer ${owner.key}` } });
		expect(owners.status).toBe(401);
		const browser = await setupCall("GET", "/auth/setup/rebuild", undefined, { origin: ORIGIN });
		expect(browser.status).toBe(403);
		const browserPost = await setupCall("POST", "/auth/setup/rebuild/objects", begin, { origin: ORIGIN });
		expect(browserPost.status).toBe(403);
		const status = await ok<RebuildStatus>("GET", "/auth/setup/rebuild");
		expect({ directory: status.directory, rebuild: status.rebuild }).toEqual({
			directory: "has_accounts",
			rebuild: null,
		});
		const accounts = await setupCall("POST", "/auth/setup/rebuild/objects", { ...begin, d1_migrations: [] });
		expect(accounts.status).toBe(409);
		const blob = await setupCall("POST", "/auth/setup/rebuild/blobs", { key: "chat/emoji/x", content_base64: "" });
		expect(blob.status).toBe(409);
	});

	it("keeps the restore of the directory and of the Chat state of a principal out of the operations", async () => {
		for (const kind of ["principal", "directory"] as const) {
			await expect(
				owner.call("backups.restore_begin", {
					kind,
					id: kind === "directory" ? "directory" : ada.id,
					snapshot_id: "s",
					schema_version: 0,
					ddl: [],
				}),
			).rejects.toMatchObject({ code: "invalid" });
		}
	});
});

describe("the coverage of the rebuild", () => {
	it("inserts each copied table of the directory in a set order", async () => {
		const { results } = await env.DIRECTORY.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{
			name: string;
		}>();
		const present = new Set(results.map((row) => row.name));
		const copied = Object.entries(DIRECTORY_BACKUP_TABLES)
			.filter(([name, rule]) => rule === "copy" && present.has(name) && !DIRECTORY_COMPARED_TABLES.includes(name))
			.map(([name]) => name)
			.sort();
		expect([...DIRECTORY_RESTORE_ORDER].sort()).toEqual(copied);
		expect(new Set(DIRECTORY_RESTORE_ORDER).size).toBe(DIRECTORY_RESTORE_ORDER.length);
	});

	it("can restore each kind of the registry", () => {
		for (const [kind, info] of Object.entries(KINDS)) {
			if (info.className === null) continue;
			const cls = (dock as unknown as Record<string, { prototype: { backupRestore?: unknown } } | undefined>)[
				info.className
			];
			expect(typeof cls?.prototype.backupRestore, kind).toBe("function");
		}
		// get_instance tells the CLI how each kind comes back, so it names the kinds that the operations restore.
		const live = Object.entries(KINDS).filter(([, info]) => info.restore === "user");
		expect(live.map(([kind]) => kind).sort()).toEqual([...LIVE_RESTORE_KINDS].sort());
	});
});

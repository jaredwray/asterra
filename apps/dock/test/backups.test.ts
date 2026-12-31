import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
	ALL_SCOPES,
	backupOperations,
	type InputOf,
	meetCallPath,
	type OperationName,
	type OutputOf,
} from "@asterra/contracts";
import { docSchema } from "@asterra/contracts/doc-model";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EXCLUDED_CLASSES, isBackupBlobKey, KINDS } from "../src/archive/index.ts";
import { undeletePrincipal } from "../src/identity/store.ts";
import { runScheduled } from "../src/scheduled.ts";
import wrangler from "../wrangler.jsonc?raw";
import { DocClient } from "./doc-client.ts";
import {
	type Actor,
	api,
	base64,
	bearer,
	callTool,
	codeOf,
	createActor,
	drainDrive,
	drainOutbox,
	fakeEmailService,
	fromBase64,
	PASSWORD,
	seedOrg,
	sessionApi,
	signIn,
	withEnv,
} from "./helpers.ts";
import { fakeRealtime } from "./realtime-fake.ts";

// The backup operations: the CLI reads each object page by page, and puts the objects of one person back.

type Record_ = { t: string; [key: string]: unknown };
type Kind = InputOf<"backups.export_object">["kind"];

let owner: Actor;
let ada: Actor;
let bot: Actor;

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
});

/** Reads all the records of one object, in small pages, as the CLI does. */
async function exportAll(actor: Actor, kind: Kind, id: string, maxBytes = 4096): Promise<Record_[]> {
	const records: Record_[] = [];
	let cursor: string | undefined;
	let pages = 0;
	do {
		const page: OutputOf<"backups.export_object"> = await actor.call("backups.export_object", {
			kind,
			id,
			max_bytes: maxBytes,
			...(cursor ? { cursor } : {}),
		});
		expect(page.untrusted).toBe(true);
		records.push(...(page.records as Record_[]));
		cursor = page.next_cursor ?? undefined;
		pages += 1;
	} while (cursor);
	expect(records.at(-1)?.t).toBe("end");
	return Object.assign(records, { pages });
}

/** Puts one object back from its records, in small batches, as the CLI does. */
async function restoreAll(
	actor: Actor,
	kind: Kind,
	id: string,
	records: readonly Record_[],
	driveId?: string,
	afterBegin?: (restoreId: string) => Promise<void>,
): Promise<{ restoreId: string; commit: OutputOf<"backups.restore_commit">; batches: Record_[][] }> {
	const header = records.find((record) => record.t === "header") as Record_ & { schema_version: number };
	const ddl = records.find((record) => record.t === "ddl") as Record_ & {
		items: InputOf<"backups.restore_begin">["ddl"];
	};
	const { restore_id } = await actor.call("backups.restore_begin", {
		kind,
		id,
		snapshot_id: "20261204T000000Z",
		schema_version: header.schema_version,
		ddl: ddl.items,
		...(driveId ? { drive_id: driveId } : {}),
	});
	await afterBegin?.(restore_id);
	const rest = records.filter((record) => record.t !== "header" && record.t !== "ddl");
	const batches: Record_[][] = [];
	for (let i = 0; i < rest.length; i += 3) batches.push(rest.slice(i, i + 3));
	for (const [index, batch] of batches.entries()) {
		await actor.call("backups.restore_rows", { restore_id, kind, id, seq: index + 1, records: batch });
	}
	const commit = await actor.call("backups.restore_commit", {
		restore_id,
		kind,
		id,
		...(driveId ? { drive_id: driveId } : {}),
	});
	return { restoreId: restore_id, commit, batches };
}

const event = (title: string): InputOf<"calendar.create_event"> =>
	({
		title,
		when: { kind: "timed", start: "2027-03-01T14:00:00Z", end: "2027-03-01T15:00:00Z", time_zone: "UTC" },
	}) as InputOf<"calendar.create_event">;

describe("who can call the backup operations", () => {
	it("lets only the owner call them, through REST and MCP, with the scope of each operation", async () => {
		expect((await owner.call("backups.get_instance")).format_version).toBe(1);
		const admin = await createActor(owner, {
			kind: "human",
			display_name: "Ann Admin",
			address: "ann@dock.test",
			password: PASSWORD,
			org_role: "admin",
		});
		// Each operation checks the caller itself: an admin token can hold the backup scopes of its own grant.
		const key = `drive/${ada.id}/itm_x/ver_x`;
		const target = { kind: "mailbox", id: ada.id } as const;
		const calls: { [Op in OperationName]?: InputOf<Op> } = {
			"backups.get_instance": {},
			"backups.list_objects": {},
			"backups.export_object": target,
			"backups.list_blobs": { prefix: `drive/${ada.id}/` },
			"backups.read_blob": { key },
			"backups.restore_begin": { ...target, snapshot_id: "s", schema_version: 0, ddl: [] },
			"backups.restore_rows": { ...target, restore_id: "rst_x", seq: 1, records: [] },
			"backups.restore_commit": { ...target, restore_id: "rst_x" },
			"backups.write_blob": { key, content_base64: base64("x") },
			"backups.undelete_principal": { principal_id: ada.id, primary_address: "ada@dock.test" },
		};
		const backupOps = Object.keys(backupOperations) as OperationName[];
		expect(Object.keys(calls).sort()).toEqual([...backupOps].sort());
		// The session of the owner holds each scope, but a browser session cannot call a backup operation.
		const session = sessionApi(await signIn(owner.address));
		for (const op of backupOps) {
			for (const caller of [admin, ada, bot])
				expect(await codeOf(caller.call(op, calls[op] as never)), op).toBe("forbidden");
			expect(await codeOf(session(op, calls[op] as never)), op).toBe("forbidden");
		}
		expect((await owner.call("backups.get_instance")).format_version).toBe(1);

		// The same for a team mailbox, a shared drive and a room: Ada is a member of each, and the manager of the drive
		// and the owner of the room. Only the owner of the organization lists, copies or restores them.
		const { team_mailbox: team } = await owner.call("directory.create_team_mailbox", {
			display_name: "Sales",
			address: "sales@dock.test",
			member_ids: [ada.id],
		});
		const { shared_drive: drive } = await owner.call("drive.create_shared_drive", {
			name: "Plans",
			members: [{ principal_id: ada.id, role: "manager" }],
		});
		const { room } = await ada.call("chat.create_room", { kind: "private", name: "Ops", member_ids: [admin.id] });
		for (const object of [
			{ kind: "mailbox", id: team.id },
			{ kind: "drive", id: drive.id },
			{ kind: "chat_room", id: room.id },
		] as const) {
			const restore = { ...object, restore_id: "rst_x" };
			const prefix = { mailbox: "mail/raw", drive: "drive", chat_room: "chat" }[object.kind];
			const key = `${prefix}/${object.id}/x`;
			const objectCalls: [OperationName, unknown][] = [
				["backups.list_objects", { object_id: object.id }],
				["backups.list_blobs", { prefix: `${prefix}/${object.id}/` }],
				["backups.read_blob", { key }],
				["backups.write_blob", { key, content_base64: base64("x") }],
				["backups.export_object", object],
				["backups.restore_begin", { ...object, snapshot_id: "s", schema_version: 0, ddl: [] }],
				["backups.restore_rows", { ...restore, seq: 1, records: [] }],
				["backups.restore_commit", restore],
			];
			for (const [op, input] of objectCalls) {
				for (const caller of [admin, ada, bot]) {
					expect(await codeOf(caller.call(op, input as never)), `${op} ${object.kind}`).toBe("forbidden");
				}
				expect(await codeOf(session(op, input as never)), `${op} ${object.kind}`).toBe("forbidden");
			}
			expect((await owner.call("backups.list_objects", { object_id: object.id })).objects[0]?.id).toBe(object.id);
		}

		// A cron token reads, and cannot restore.
		const { api_key } = await session("account.create_api_key", { label: "cron", scopes: ["backups.read"] });
		const cron = api(api_key.secret);
		expect((await cron("backups.list_objects", {})).objects[0]).toMatchObject({ kind: "directory" });
		expect(
			await codeOf(
				cron("backups.restore_begin", { kind: "mailbox", id: ada.id, snapshot_id: "s", schema_version: 0, ddl: [] }),
			),
		).toBe("forbidden");
		expect(
			await codeOf(cron("backups.undelete_principal", { principal_id: ada.id, primary_address: "ada@dock.test" })),
		).toBe("forbidden");
		// A token without the scopes reads nothing.
		const narrow = await session("account.create_api_key", {
			label: "mail",
			scopes: ALL_SCOPES.filter((scope) => !scope.startsWith("backups.")),
		});
		expect(await codeOf(api(narrow.api_key.secret)("backups.get_instance"))).toBe("forbidden");

		// An admin cannot give the backup scopes to a token of the owner.
		expect(
			await codeOf(
				admin.call("account.create_api_key", { principal_id: owner.id, label: "x", scopes: ["backups.read"] }),
			),
		).toBe("forbidden");

		// MCP has the same tools, and marks the records as untrusted.
		const tool = await callTool(owner.key, "backups_export_object", { kind: "calendar", id: ada.id });
		expect(tool.isError).toBeFalsy();
		expect(tool.structuredContent).toMatchObject({ untrusted: true });
		expect((await callTool(ada.key, "backups_get_instance")).isError).toBe(true);
	});
});

describe("the coverage of the backups", () => {
	it("names each Durable Object class as a kind or as excluded", () => {
		const classes = [...wrangler.matchAll(/"class_name":\s*"([A-Za-z]+)"/g)].map((match) => match[1] as string);
		const covered = new Set([
			...Object.values(KINDS)
				.map((kind) => kind.className)
				.filter((name) => name !== null),
			...Object.keys(EXCLUDED_CLASSES),
		]);
		expect(classes.length).toBeGreaterThan(5);
		expect(classes.filter((name) => !covered.has(name))).toEqual([]);
	});

	it("has a rule for each table of each object and of D1, and a prefix for each blob", async () => {
		await owner.call("mail.send", { to: ["ada@dock.test"], subject: "Hi", text: "Hello" });
		await drainOutbox(owner.id);
		await ada.call("drive.upload_file", { name: "a.txt", mime_type: "text/plain", content_base64: base64("hello") });
		const doc = await ada.call("docs.create", { name: "Plan", markdown: "# Plan" });
		await ada.call("calendar.create_event", event("Standup"));
		const room = (await ada.call("chat.create_room", { kind: "private", name: "Team", member_ids: [owner.id] })).room;
		await ada.call("chat.post_message", { room_id: room.id, text: "hi" });

		// An export refuses a store with a table that has no rule, so each export that ends proves its coverage.
		const objects: [Kind, string][] = [
			["directory", "directory"],
			["mailbox", ada.id],
			["drive", ada.id],
			["document", doc.item.id],
			["calendar", ada.id],
			["principal", ada.id],
			["chat_room", room.id],
		];
		for (const [kind, id] of objects) {
			const records = await exportAll(owner, kind, id, 4 * 1024 * 1024);
			expect(records[0]).toMatchObject({ t: "header", kind, id });
		}
		const keys = (await env.BLOBS.list()).objects.map((object) => object.key);
		expect(keys.length).toBeGreaterThan(2);
		expect(keys.filter((key) => !isBackupBlobKey(key, "key"))).toEqual([]);
	});

	it("refuses to export a store with a table that has no rule, and names the table", async () => {
		await ada.call("mail.list_threads", {});
		await runInDurableObject(env.MAILBOX.get(env.MAILBOX.idFromName(ada.id)), (_i, state) => {
			state.storage.sql.exec("CREATE TABLE surprise (id INTEGER PRIMARY KEY)");
		});
		const failed = await owner.call("backups.export_object", { kind: "mailbox", id: ada.id }).then(
			() => null,
			(error: unknown) => error,
		);
		expect(failed).toBeInstanceOf(Error);
		const page = await runInDurableObject(env.MAILBOX.get(env.MAILBOX.idFromName(ada.id)), (instance) =>
			instance.backupExport({ cursor: null, maxBytes: 4096 }).catch((error: unknown) => String(error)),
		);
		expect(page).toMatch(/surprise/);
	});
});

describe("the export of the directory", () => {
	it("copies the people and their credentials as D1 has them, and leaves out the sessions", async () => {
		await signIn(ada.address);
		// An old webhook table can hold a signing secret as plaintext, so its rows stay out of the backup.
		await env.DIRECTORY.prepare(
			`INSERT INTO webhooks (id, mailbox_id, created_by, credential_kind, url, label, secret, created_at)
			VALUES ('whk_old', ?1, ?1, 'session', 'https://example.com/hook', 'old', 'whsec_plaintext_secret', '2025-01-01')`,
		)
			.bind(ada.id)
			.run();
		const records = await exportAll(owner, "directory", "directory", 4 * 1024 * 1024);
		const tables = new Set(records.filter((record) => record.t === "rows").map((record) => record.table));
		expect(tables.has("principals")).toBe(true);
		expect(tables.has("api_keys")).toBe(true);
		expect(tables.has("sessions")).toBe(false);
		const text = JSON.stringify(records);
		// A token is stored as a hash: its secret is not in the backup.
		expect(text).not.toContain(ada.key);
		expect(text).not.toContain(PASSWORD);
		expect(text).not.toContain("whsec_plaintext_secret");
		// The schema of each table is in the backup, also of a table whose rows it leaves out.
		const ddl = records.find((record) => record.t === "ddl") as unknown as { items: { name: string }[] };
		expect(ddl.items.map((item) => item.name)).toContain("sessions");
	});
});

describe("the snapshot of the directory", () => {
	// D1 keeps its tables from test to test, so each test starts with no snapshot.
	beforeEach(async () => {
		await env.DIRECTORY.batch([
			env.DIRECTORY.prepare("DROP TABLE IF EXISTS __backup_export_rows"),
			env.DIRECTORY.prepare("DROP TABLE IF EXISTS __backup_export"),
		]);
	});

	/** The snapshots of directory exports and their rows, or null when the tables do not exist. */
	async function snapshots(): Promise<{ states: number; rows: number } | null> {
		const exists = await env.DIRECTORY.prepare(
			"SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('__backup_export', '__backup_export_rows')",
		).first<{ n: number }>();
		if (exists?.n !== 2) return null;
		return await env.DIRECTORY.prepare(
			"SELECT (SELECT COUNT(*) FROM __backup_export) AS states, (SELECT COUNT(*) FROM __backup_export_rows) AS rows",
		).first<{ states: number; rows: number }>();
	}
	const page = (cursor?: string, allowChanges = false) => ({
		kind: "directory" as const,
		id: "directory",
		max_bytes: 4096,
		...(cursor ? { cursor } : {}),
		...(allowChanges ? { allow_changes: true } : {}),
	});

	it("reads one state of the directory: a write between two pages is not in the export, and does not stop it", async () => {
		const before = await env.DIRECTORY.prepare("SELECT COUNT(*) AS n FROM principals").first<{ n: number }>();
		const first = await owner.call("backups.export_object", page());
		expect(first.next_cursor).toMatch(/^x:/);
		const { principal } = await owner.call("directory.create_service_account", {
			display_name: "CI",
			address: "ci@dock.test",
		});
		const records = [...(first.records as Record_[])];
		let cursor = first.next_cursor ?? undefined;
		while (cursor) {
			const next: OutputOf<"backups.export_object"> = await owner.call("backups.export_object", page(cursor));
			records.push(...(next.records as Record_[]));
			cursor = next.next_cursor ?? undefined;
		}
		const principals = records
			.filter((record) => record.t === "rows" && record.table === "principals")
			.flatMap((record) => record.rows as unknown[][]);
		expect(principals).toHaveLength(before?.n ?? -1);
		expect(JSON.stringify(principals)).not.toContain(principal.id);
		expect((records.at(-1) as unknown as { tables: Record<string, number> }).tables.principals).toBe(before?.n);
		// The last page deletes the snapshot.
		expect(await snapshots()).toEqual({ states: 0, rows: 0 });
	});

	it("gives the rows of a live read, also for quotes, control characters and NULL, and falls back for bytes", async () => {
		const read = async (allowChanges: boolean) => {
			const records: Record_[] = [];
			let cursor: string | undefined;
			do {
				const next: OutputOf<"backups.export_object"> = await owner.call("backups.export_object", {
					...page(cursor, allowChanges),
					max_bytes: 4 * 1024 * 1024,
				});
				records.push(...(next.records as Record_[]));
				cursor = next.next_cursor ?? undefined;
			} while (cursor);
			// The header holds the time of the read.
			return records.filter((record) => record.t !== "header");
		};
		const text = 'a "quote", a back\\slash, a new\nline, a tab\t, \u0001, ünï and 😀';
		await env.DIRECTORY.prepare("UPDATE principals SET description = ? WHERE id = ?").bind(text, bot.id).run();
		const snapshot = await read(false);
		expect(JSON.stringify(snapshot)).toContain(JSON.stringify(text));
		expect(snapshot).toEqual(await read(true));
		// JSON cannot hold bytes, so the copy fails and leaves nothing. The CLI then reads the directory live.
		await env.DIRECTORY.prepare("UPDATE principals SET description = X'00ff' WHERE id = ?").bind(bot.id).run();
		expect(await codeOf(owner.call("backups.export_object", page()))).toBe("conflict");
		expect(await snapshots()).toEqual({ states: 0, rows: 0 });
		expect(JSON.stringify(await read(true))).toContain('{"$b64":"AP8="}');
	});

	it("refuses a page whose snapshot is gone, a forged cursor and a third export, and reads live with allow_changes", async () => {
		const idOf = (cursor: string) => (JSON.parse(fromBase64(cursor.slice(2))) as { x: string }).x;
		const idle = (cursor: string, ms: number) =>
			env.DIRECTORY.prepare("UPDATE __backup_export SET used_at = ? WHERE id = ?")
				.bind(Date.now() - ms, idOf(cursor))
				.run();
		const a = await owner.call("backups.export_object", page());
		const b = await owner.call("backups.export_object", page());
		expect(await codeOf(owner.call("backups.export_object", page()))).toBe("conflict");
		// The cursor of a snapshot holds an id that the export compares, never a name.
		const forged = `x:${base64(JSON.stringify({ x: 'a"; DROP TABLE principals; --', t: 0, k: 0, n: {} }))}`;
		expect(await codeOf(owner.call("backups.export_object", page(forged)))).toBe("invalid");
		// The CLI retries a first page whose answer it lost. When the snapshots are full, a new export deletes each one
		// that no page read for 5 minutes. A slow export between two pages keeps its snapshot.
		await idle(a.next_cursor as string, 2 * 60 * 1000);
		expect(await codeOf(owner.call("backups.export_object", page()))).toBe("conflict");
		await idle(a.next_cursor as string, 6 * 60 * 1000);
		const c = await owner.call("backups.export_object", page());
		expect(c.next_cursor).toMatch(/^x:/);
		expect(await codeOf(owner.call("backups.export_object", page(a.next_cursor as string)))).toBe("conflict");
		// An export that no page read for 15 minutes loses its snapshot: the hourly job deletes it.
		await idle(c.next_cursor as string, 16 * 60 * 1000);
		await runScheduled(env, Date.now());
		expect((await snapshots())?.states).toBe(1);
		expect(await codeOf(owner.call("backups.export_object", page(c.next_cursor as string)))).toBe("conflict");
		const next = await owner.call("backups.export_object", page(b.next_cursor as string));
		expect(next.records.length).toBeGreaterThan(0);
		// With allow_changes, the export reads the live tables, with no snapshot.
		const states = (await snapshots())?.states;
		const live = await owner.call("backups.export_object", page(undefined, true));
		expect(live.next_cursor).not.toMatch(/^x:/);
		expect((await snapshots())?.states).toBe(states);
		// A cursor of a live read does not go on without allow_changes: those pages would not be one state.
		expect(await codeOf(owner.call("backups.export_object", page(live.next_cursor as string)))).toBe("invalid");
		const more = await owner.call("backups.export_object", page(live.next_cursor as string, true));
		expect(more.records.length).toBeGreaterThan(0);
	});

	it("gives a retried first page with the same idempotency key the same snapshot", async () => {
		const idOf = (cursor: string | null) => (JSON.parse(fromBase64((cursor as string).slice(2))) as { x: string }).x;
		const keyed = (key: string) => ({ ...page(), idempotency_key: key });
		// The CLI retries a first page whose answer it lost, at once. Each retry must not take a new snapshot.
		const [one, two] = await Promise.all([
			owner.call("backups.export_object", keyed("retry-first-page-a")),
			owner.call("backups.export_object", keyed("retry-first-page-a")),
		]);
		const three = await owner.call("backups.export_object", keyed("retry-first-page-a"));
		expect(idOf(two.next_cursor)).toBe(idOf(one.next_cursor));
		expect(three).toEqual(one);
		expect((await snapshots())?.states).toBe(1);
		// The set is full with a second export, and a retry of the first one still gets its snapshot.
		await owner.call("backups.export_object", keyed("retry-first-page-b"));
		expect(idOf((await owner.call("backups.export_object", keyed("retry-first-page-a"))).next_cursor)).toBe(
			idOf(one.next_cursor),
		);
		expect(await codeOf(owner.call("backups.export_object", keyed("retry-first-page-c")))).toBe("conflict");
		expect((await snapshots())?.states).toBe(2);
	});

	it("refuses the last page when the snapshot lost rows during the export", async () => {
		const first = await owner.call("backups.export_object", page());
		// Rows of the copy go, as when the job deletes a snapshot during a page: the export must not end short.
		await env.DIRECTORY.prepare(
			"DELETE FROM __backup_export_rows WHERE seq IN (SELECT seq FROM __backup_export_rows ORDER BY seq DESC LIMIT 1)",
		).run();
		let cursor = first.next_cursor as string | null;
		let code = "";
		while (cursor !== null) {
			const next = await owner.call("backups.export_object", page(cursor)).catch((error: { code?: string }) => {
				code = error.code ?? "";
				return null;
			});
			cursor = next?.next_cursor ?? null;
		}
		expect(code).toBe("conflict");
		expect(await snapshots()).toEqual({ states: 0, rows: 0 });
	});
});

describe("the export of one object", () => {
	it("refuses the next page of an object that changed after the first page, unless the caller allows changes", async () => {
		for (const subject of ["One", "Two", "Three"]) {
			await owner.call("mail.send", { to: ["ada@dock.test"], subject, text: "x".repeat(3000) });
		}
		await drainOutbox(owner.id);
		const first = await owner.call("backups.export_object", { kind: "mailbox", id: ada.id, max_bytes: 4096 });
		expect(first.next_cursor).not.toBeNull();
		const cursor = first.next_cursor as string;
		// A read of the mailbox changes nothing, so the export goes on.
		await ada.call("mail.list_threads", {});
		const second = await owner.call("backups.export_object", { kind: "mailbox", id: ada.id, max_bytes: 4096, cursor });
		expect(second.records.length).toBeGreaterThan(0);
		// A write between two pages could give a message without its labels, so the export must start again.
		const [thread] = (await ada.call("mail.list_threads", {})).threads;
		await ada.call("mail.modify_threads", { thread_ids: [thread?.id as string], add_label_ids: ["STARRED"] });
		const next = { kind: "mailbox" as const, id: ada.id, max_bytes: 4096, cursor: second.next_cursor as string };
		expect(await codeOf(owner.call("backups.export_object", next))).toBe("conflict");
		const allowed = await owner.call("backups.export_object", { ...next, allow_changes: true });
		expect(allowed.records.length).toBeGreaterThan(0);
	});
});

describe("the restore of a person", () => {
	it("puts the mail, the drive, the docs and the calendar of a person back as they were in the snapshot", async () => {
		await owner.call("mail.send", { to: ["ada@dock.test"], subject: "Budget", text: "The numbers for Q1" });
		await drainOutbox(owner.id);
		const label = await ada.call("mail.create_label", { name: "Finance" });
		const [thread] = (await ada.call("mail.list_threads", {})).threads;
		await ada.call("mail.modify_threads", { thread_ids: [thread?.id as string], add_label_ids: [label.id] });
		const file = (
			await ada.call("drive.upload_file", {
				name: "notes.txt",
				mime_type: "text/plain",
				content_base64: base64("the first notes"),
			})
		).item;
		const doc = await ada.call("docs.create", { name: "Plan", markdown: "# Plan\n\nShip it.\n" });
		const { event: standup } = await ada.call("calendar.create_event", event("Standup"));

		const snapshot = {
			mailbox: await exportAll(owner, "mailbox", ada.id),
			drive: await exportAll(owner, "drive", ada.id),
			document: await exportAll(owner, "document", doc.item.id),
			calendar: await exportAll(owner, "calendar", ada.id),
		};
		expect((snapshot.mailbox as unknown as { pages: number }).pages).toBeGreaterThan(1);
		const blobs = new Map<string, string>();
		for (const prefix of [`mail/raw/${ada.id}/`, `drive/${ada.id}/`]) {
			for (const blob of (await owner.call("backups.list_blobs", { prefix })).blobs) {
				blobs.set(blob.key, (await owner.call("backups.read_blob", { key: blob.key })).content_base64);
			}
		}

		// After the snapshot: mail goes and comes, the file is deleted, the doc changes and the event is deleted.
		await ada.call("mail.modify_threads", { thread_ids: [thread?.id as string], add_label_ids: ["TRASH"] });
		await owner.call("mail.send", { to: ["ada@dock.test"], subject: "Later", text: "After the backup" });
		await drainOutbox(owner.id);
		await ada.call("drive.trash_items", { item_ids: [file.id] });
		await ada.call("drive.delete_items", { item_ids: [file.id] });
		await drainDrive(ada.id);
		await ada.call("docs.update", { item_id: doc.item.id, markdown: "# Plan\n\nCancel it.\n" });
		await ada.call("calendar.delete_event", { event_id: standup.id });

		for (const kind of ["mailbox", "drive", "calendar"] as const) {
			const { commit } = await restoreAll(owner, kind, ada.id, snapshot[kind]);
			expect(commit.already_committed).toBe(false);
		}
		const docRestore = await restoreAll(owner, "document", doc.item.id, snapshot.document, ada.id);
		// The CLI writes each blob that R2 does not have.
		const present = new Set<string>();
		for (const prefix of [`mail/raw/${ada.id}/`, `drive/${ada.id}/`]) {
			for (const blob of (await owner.call("backups.list_blobs", { prefix })).blobs) present.add(blob.key);
		}
		const missing = [...blobs.keys()].filter((key) => !present.has(key));
		expect(missing.length).toBeGreaterThan(0);
		for (const key of missing) {
			await owner.call("backups.write_blob", { key, content_base64: blobs.get(key) as string });
		}

		const threads = (await ada.call("mail.list_threads", {})).threads;
		expect(threads.map((item) => item.subject)).toEqual(["Budget"]);
		expect((await ada.call("mail.list_threads", { query: "numbers" })).threads).toHaveLength(1);
		expect((await ada.call("mail.list_threads", { query: "label:Finance" })).threads).toHaveLength(1);
		const download = await ada.call("drive.download_file", { item_id: file.id });
		expect(fromBase64(download.content_base64)).toBe("the first notes");
		const restored = await ada.call("docs.get", { item_id: doc.item.id });
		expect(restored.markdown).toBe("# Plan\n\nShip it.\n");
		// The restored doc has no log: a merge from a revision before the restore has no base.
		const merge = { item_id: doc.item.id, markdown: "x", base_revision: doc.revision, on_conflict: "merge" as const };
		expect(await codeOf(ada.call("docs.update", merge))).toBe("conflict");
		expect(restored.revision).toBeGreaterThan(doc.revision);
		const events = await ada.call("calendar.list_events", {
			time_min: "2027-03-01T00:00:00Z",
			time_max: "2027-03-02T00:00:00Z",
		});
		expect(events.events.map((item) => item.title)).toEqual(["Standup"]);

		// A second commit and a repeated batch change nothing. A second commit sets the alarm again, so a commit that
		// failed after its transaction (for example, in the call that sets the alarm) gets its alarm on the retry.
		const docStub = env.DOCUMENT.get(env.DOCUMENT.idFromName(doc.item.id));
		await runInDurableObject(docStub, async (_i, state) => {
			state.storage.sql.exec(
				"INSERT INTO attachments (id, blob_key, size, meta, created_at, unused_since) VALUES ('att_x', ?, 1, '{}', ?, ?)",
				`document/${doc.item.id}/att_x`,
				Date.now(),
				Date.now(),
			);
			await state.storage.deleteAlarm();
		});
		const again = await owner.call("backups.restore_commit", {
			restore_id: docRestore.restoreId,
			kind: "document",
			id: doc.item.id,
			drive_id: ada.id,
		});
		expect(again.already_committed).toBe(true);
		expect(await runInDurableObject(docStub, (_i, state) => state.storage.getAlarm())).not.toBeNull();
		await runInDurableObject(docStub, (_i, state) =>
			state.storage.sql.exec("DELETE FROM attachments WHERE id = 'att_x'"),
		);
		expect(
			(
				await owner.call("backups.restore_rows", {
					restore_id: docRestore.restoreId,
					kind: "document",
					id: doc.item.id,
					seq: 1,
					records: docRestore.batches[0] ?? [],
				})
			).accepted_seq,
		).toBe(1);
		expect((await ada.call("docs.get", { item_id: doc.item.id })).markdown).toBe("# Plan\n\nShip it.\n");
	});

	it("puts the threads of a doc back at their places, with the changes that are in the log only", async () => {
		const { item } = await ada.call("docs.create", { name: "Plan", markdown: "Same.\n\nSame.\n\nThe budget.\n" });
		const at = { space_id: ada.id, item_id: item.id };
		await ada.call("drive.share_item", { item_id: item.id, principal_id: bot.id, role: "commenter" });
		// A search for this text finds two places, so only the stored place is right.
		const range = { from: 8, to: 12 };
		await ada.call("comments.create", { ...at, text: "This one. @bot", range, base_revision: 1 });
		await ada.call("comments.create", { ...at, text: "About all." });
		const client = await DocClient.open(at, bearer(ada.key));
		const change = (text: string) => client.edit((tr) => tr.insert(1, docSchema.text(text))).flush();
		// The object writes the first change at once. The second one is in the log only, and the log is not in a backup.
		await change("a ");
		await change("b ");
		await ada.call("comments.create", { ...at, text: "How much?", find: "budget" });
		await ada.call("comments.create", { ...at, find: "The", replace: "A" });
		const snapshot = await exportAll(owner, "document", item.id);

		await ada.call("docs.update", { ...at, markdown: "Gone.\n" });
		await restoreAll(owner, "document", item.id, snapshot, ada.id);
		const { threads } = await ada.call("comments.list", at);
		expect(
			threads.map(({ comments, quote, place, suggestion }) => [
				comments[0]?.text,
				quote,
				place && { from: place.from, to: place.to },
				suggestion?.replace,
			]),
		).toEqual([
			["This one. @bot", "Same", { from: 12, to: 16 }, undefined],
			["About all.", null, null, undefined],
			["How much?", "budget", { from: 23, to: 29 }, undefined],
			["", "The", { from: 19, to: 22 }, "A"],
		]);
		// A restored doc sends no old notification.
		const waiting = await runInDurableObject(env.DOCUMENT.get(env.DOCUMENT.idFromName(item.id)), (_i, state) =>
			state.storage.sql.exec("SELECT id FROM comment_outbox").toArray(),
		);
		expect(waiting).toEqual([]);
	});

	it("puts the threads of a sheet back at their cells", async () => {
		const { item } = await ada.call("sheets.create", { name: "Budget" });
		const at = { space_id: ada.id, item_id: item.id };
		await ada.call("sheets.update_cells", { ...at, cells: [{ cell: "B2", input: "40" }] });
		await ada.call("comments.create", { ...at, text: "How much?", cell: "B2" });
		const before = await ada.call("comments.list", at);
		expect(before.threads[0]?.cell).toMatchObject({ cell: "B2", tab_exists: true });
		const snapshot = await exportAll(owner, "document", item.id);
		await ada.call("comments.delete", { ...at, thread_id: before.threads[0]?.id ?? "" });
		await restoreAll(owner, "document", item.id, snapshot, ada.id);
		expect((await ada.call("comments.list", at)).threads).toEqual(before.threads);
	});

	it("does not send again the mail that waited at the time of the snapshot", async () => {
		const email = await fakeEmailService(owner.id);
		const stub = env.MAILBOX.get(env.MAILBOX.idFromName(owner.id));
		// The first try fails, so the delivery waits in the outbox at the time of the snapshot.
		email.fail = new Error("try again later");
		const sent = await owner.call("mail.send", { to: ["someone@example.com"], subject: "Offer", text: "Hello" });
		await runDurableObjectAlarm(stub);
		const snapshot = await exportAll(owner, "mailbox", owner.id);
		expect(JSON.stringify(snapshot)).toContain('"queued"');
		email.fail = null;
		await runInDurableObject(stub, (_i, state) => state.storage.sql.exec("UPDATE outbox SET next_attempt_at = 0"));
		await drainOutbox(owner.id);
		expect(email.sent).toHaveLength(1);
		await restoreAll(owner, "mailbox", owner.id, snapshot);
		await runDurableObjectAlarm(stub);
		expect(email.sent).toHaveLength(1);
		const thread = await owner.call("mail.get_thread", { thread_id: (sent as { thread_id: string }).thread_id });
		expect(JSON.stringify(thread)).toContain("restored from a backup");
	});

	it("stops auto delete during the restore, and gives the restored mail in Trash all its days", async () => {
		await owner.call("mail.update_org_settings", { auto_delete: { enabled: true, days: 30, allow_override: false } });
		await owner.call("mail.send", { to: ["ada@dock.test"], subject: "Budget", text: "The numbers for Q1" });
		await drainOutbox(owner.id);
		const [thread] = (await ada.call("mail.list_threads", {})).threads;
		await ada.call("mail.modify_threads", { thread_ids: [thread?.id as string], add_label_ids: ["TRASH"] });
		const box = env.MAILBOX.get(env.MAILBOX.idFromName(ada.id));
		const old = () =>
			runInDurableObject(box, (_i, state) => {
				state.storage.sql.exec("UPDATE messages SET binned_at = 1");
				state.storage.sql.exec("UPDATE meta SET value = '0' WHERE key = 'auto_delete_next_at'");
			});
		const look = async () => {
			await runInDurableObject(box, (_i, state) => state.storage.setAlarm(Date.now() + 60_000));
			await runDurableObjectAlarm(box);
			return (await ada.call("mail.list_threads", { query: "in:trash" })).threads.map((item) => item.subject);
		};
		await old();
		const snapshot = await exportAll(owner, "mailbox", ada.id);
		await restoreAll(owner, "mailbox", ada.id, snapshot, undefined, async () => {
			// The CLI reads now which raw objects R2 has. An erase would delete one that the snapshot needs.
			expect(await look()).toEqual(["Budget"]);
		});
		expect(await look()).toEqual(["Budget"]);
		// The pause ends with the commit, so a later look erases the mail after its days.
		await old();
		expect(await look()).toEqual([]);
	});

	it("ends each agent draft that waits, and keeps a draft that got a decision after the snapshot", async () => {
		const email = await fakeEmailService(bot.id);
		const hold = async (subject: string) => {
			const held = await bot.call("mail.send", { to: ["customer@example.org"], subject, text: "Pay us." });
			if (held.status !== "pending_approval") throw new Error(`the message did not wait: ${held.status}`);
			return held.draft_id;
		};
		const approved = await hold("Approved after the snapshot");
		const waiting = await hold("Waits in the snapshot");
		const snapshot = await exportAll(owner, "mailbox", bot.id);
		await ada.call("mail.approve_draft", { draft_id: approved });
		await drainOutbox(bot.id);
		expect(email.sent).toHaveLength(1);
		const newer = await hold("Made after the snapshot");
		const statusOf = async (id: string) => (await bot.call("mail.get_pending_draft", { draft_id: id })).status;
		const decided = await statusOf(approved);

		await restoreAll(owner, "mailbox", bot.id, snapshot);
		// The draft that went out keeps its decision, so nobody can approve it a second time.
		expect(await statusOf(approved)).toBe(decided);
		expect(await codeOf(ada.call("mail.approve_draft", { draft_id: approved }))).toBe("conflict");
		// No draft waits after the restore: the draft of the snapshot and the newer draft are canceled.
		expect(await statusOf(waiting)).toBe("canceled");
		expect(await statusOf(newer)).toBe("canceled");
		expect((await bot.call("mail.list_pending_drafts")).drafts).toEqual([]);
		// The index in the directory agrees with the mailbox.
		const index = await env.DIRECTORY.prepare("SELECT id, status FROM mail_drafts ORDER BY id").all<{
			id: string;
			status: string;
		}>();
		expect(Object.fromEntries(index.results.map((row) => [row.id, row.status]))).toEqual({
			[approved]: decided,
			[waiting]: "canceled",
			[newer]: "canceled",
		});
		await drainOutbox(bot.id);
		expect(email.sent).toHaveLength(1);
	});

	it("keeps the mark of a move into the drive that was done after the snapshot", async () => {
		const snapshot = await exportAll(owner, "drive", ada.id);
		const stub = env.DRIVE_SPACE.get(env.DRIVE_SPACE.idFromName(ada.id));
		// A move from a shared drive into the drive of Ada is done after the snapshot. Its source can repeat the
		// last call if its answer got lost, and the mark makes that repeat change nothing.
		const marks = () =>
			runInDurableObject(stub, (_i, state: DurableObjectState) =>
				state.storage.sql
					.exec<{ transfer_id: string }>("SELECT transfer_id FROM imports WHERE seq = -1")
					.toArray()
					.map((row) => row.transfer_id),
			);
		await runInDurableObject(stub, (_i, state: DurableObjectState) => {
			state.storage.sql.exec(
				"INSERT INTO imports (transfer_id, seq, payload, created_at) VALUES ('trf_after', -1, '', ?)",
				Date.now(),
			);
		});
		await restoreAll(owner, "drive", ada.id, snapshot);
		expect(await marks()).toEqual(["trf_after"]);
	});

	it("drops a row that points to a row that is not in the snapshot", async () => {
		await owner.call("mail.send", { to: ["ada@dock.test"], subject: "Kept", text: "One" });
		await owner.call("mail.send", { to: ["ada@dock.test"], subject: "Gone", text: "Two" });
		await drainOutbox(owner.id);
		const snapshot = await exportAll(owner, "mailbox", ada.id, 4 * 1024 * 1024);
		// The thread went away between two pages of the export, after the page of its message.
		const threads = snapshot.find((record) => record.t === "rows" && record.table === "threads") as Record_ & {
			columns: string[];
			rows: unknown[][];
		};
		const subject = threads.columns.indexOf("subject");
		threads.rows = threads.rows.filter((row) => row[subject] !== "Gone");
		const end = snapshot.at(-1) as Record_ & { tables: Record<string, number> };
		end.tables.threads = threads.rows.length;
		const { commit } = await restoreAll(owner, "mailbox", ada.id, snapshot);
		expect(commit.orphan_rows).toBe(1);
		expect((await ada.call("mail.list_threads", {})).threads.map((item) => item.subject)).toEqual(["Kept"]);
	});

	it("changes nothing when the work after the copy fails, and refuses a restore without all its records", async () => {
		await owner.call("mail.send", { to: ["ada@dock.test"], subject: "Before", text: "One" });
		await drainOutbox(owner.id);
		const snapshot = await exportAll(owner, "mailbox", ada.id, 4 * 1024 * 1024);
		await owner.call("mail.send", { to: ["ada@dock.test"], subject: "After", text: "Two" });
		await drainOutbox(owner.id);
		const subjects = async () => (await ada.call("mail.list_threads", {})).threads.map((item) => item.subject).sort();
		expect(await subjects()).toEqual(["After", "Before"]);

		// The meta row says schema 1, so the migrations run again on tables that exist, and fail.
		const broken = structuredClone(snapshot);
		const meta = broken.find((record) => record.t === "rows" && record.table === "meta") as Record_ & {
			columns: string[];
			rows: unknown[][];
		};
		const key = meta.columns.indexOf("key");
		for (const row of meta.rows) if (row[key] === "schema_version") row[meta.columns.indexOf("value")] = "1";
		const failed = await restoreAll(owner, "mailbox", ada.id, broken).then(
			() => null,
			(error: unknown) => error,
		);
		expect(failed).toBeInstanceOf(Error);
		expect(await subjects()).toEqual(["After", "Before"]);

		// Without its end record, a restore does not replace the mailbox.
		const cut = snapshot.filter((record) => record.t !== "end");
		expect(await codeOf(restoreAll(owner, "mailbox", ada.id, cut))).toBe("invalid");
		expect(await subjects()).toEqual(["After", "Before"]);
	});

	it("brings a snapshot of an older schema up to date", async () => {
		await owner.call("mail.send", { to: ["ada@dock.test"], subject: "Old", text: "From before" });
		await drainOutbox(owner.id);
		const stub = env.MAILBOX.get(env.MAILBOX.idFromName(ada.id));
		const current = await runInDurableObject(stub, (_i, state) => {
			const sql = state.storage.sql;
			const version = Number(
				sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").one().value,
			);
			// The state before the last two migrations (auto delete, and why a pending draft waits).
			sql.exec("DROP INDEX messages_binned");
			sql.exec("ALTER TABLE messages DROP COLUMN binned_at");
			sql.exec("DROP TABLE blob_deletes");
			sql.exec("ALTER TABLE drafts DROP COLUMN held_by");
			sql.exec("ALTER TABLE drafts DROP COLUMN unapproved_json");
			sql.exec("UPDATE meta SET value = ? WHERE key = 'schema_version'", String(version - 2));
			return version;
		});
		const snapshot = await exportAll(owner, "mailbox", ada.id);
		expect(snapshot[0]).toMatchObject({ schema_version: current - 2 });
		const { commit } = await restoreAll(owner, "mailbox", ada.id, snapshot);
		expect(commit.schema_version).toBe(current);
		expect((await ada.call("mail.list_threads", {})).threads.map((item) => item.subject)).toEqual(["Old"]);
		const columns = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec<{ name: string }>(
					"SELECT name FROM pragma_table_info('drafts') UNION ALL SELECT name FROM pragma_table_info('messages')",
				)
				.toArray()
				.map((column) => column.name),
		);
		expect(columns).toEqual(expect.arrayContaining(["held_by", "unapproved_json", "binned_at"]));
	});

	it("refuses a snapshot of a newer schema, and an object that it cannot restore", async () => {
		const begin = (input: Partial<InputOf<"backups.restore_begin">>) =>
			owner.call("backups.restore_begin", {
				kind: "mailbox",
				id: ada.id,
				snapshot_id: "s",
				schema_version: 0,
				ddl: [],
				...input,
			});
		expect(await codeOf(begin({ schema_version: 999 }))).toBe("conflict");
		const team = await owner.call("directory.create_team_mailbox", {
			display_name: "Sales",
			address: "sales@dock.test",
		});
		// The directory and the Chat state of a principal come back only with a rebuild. A team mailbox has no calendar.
		expect(await codeOf(begin({ kind: "directory", id: "directory" }))).toBe("invalid");
		expect(await codeOf(begin({ kind: "principal" }))).toBe("invalid");
		expect(await codeOf(begin({ kind: "calendar", id: team.team_mailbox.id }))).toBe("invalid");
		expect(await codeOf(begin({ kind: "chat_room", id: "rm_01JC0000000000000000000000" }))).toBe("not_found");
		expect(await codeOf(begin({ kind: "document", id: "itm_01JC0000000000000000000000" }))).toBe("invalid");
		expect(await codeOf(begin({ kind: "document", id: "itm_01JC0000000000000000000000", drive_id: ada.id }))).toBe(
			"not_found",
		);
		for (const sql of [
			"DROP TABLE messages",
			"CREATE TABLE x (a); DROP TABLE messages",
			"CREATE TABLE y (a)",
			"CREATE VIRTUAL TABLE x USING rtree (id, a, b)",
		]) {
			expect(await codeOf(begin({ ddl: [{ type: "table", name: "x", tbl_name: "x", sql }] }))).toBe("invalid");
		}
		// A trigger of a changed snapshot could put mail back into the outbox, so a restore makes no trigger and no view.
		const trigger = "CREATE TRIGGER x AFTER UPDATE ON delivery BEGIN INSERT INTO outbox (id) VALUES ('again'); END";
		expect(await codeOf(begin({ ddl: [{ type: "trigger", name: "x", tbl_name: "delivery", sql: trigger }] }))).toBe(
			"invalid",
		);
		expect(
			await codeOf(begin({ ddl: [{ type: "view", name: "x", tbl_name: "x", sql: "CREATE VIEW x AS SELECT 1" }] })),
		).toBe("invalid");
		await owner.call("directory.delete_principal", { principal_id: bot.id });
		expect(await codeOf(begin({ id: bot.id }))).toBe("conflict");
		// A step of an older restore is refused after a new start.
		const first = await begin({});
		await begin({});
		expect(
			await codeOf(owner.call("backups.restore_commit", { restore_id: first.restore_id, kind: "mailbox", id: ada.id })),
		).toBe("conflict");
		// The commit checks the principal again: a person deleted after the start keeps the store that they had.
		const cy = await createActor(owner, {
			kind: "human",
			display_name: "Cy",
			address: "cy@dock.test",
			password: PASSWORD,
		});
		const late = await begin({ kind: "calendar", id: cy.id });
		await owner.call("directory.delete_principal", { principal_id: cy.id });
		expect(
			await codeOf(owner.call("backups.restore_commit", { restore_id: late.restore_id, kind: "calendar", id: cy.id })),
		).toBe("conflict");
		// A step without a start changes nothing in the object.
		const rows = { restore_id: "rst_x", kind: "calendar" as const, id: ada.id, seq: 1, records: [] };
		expect(await codeOf(owner.call("backups.restore_rows", rows))).toBe("not_found");
		const state = await runInDurableObject(
			env.CALENDAR.get(env.CALENDAR.idFromName(ada.id)) as never,
			(_i, store: DurableObjectState) =>
				store.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = '__backup_state'").toArray().length,
		);
		expect(state).toBe(0);
	});
});

/** Sends each change that waits in the outbox of a room: the index, the members, the search index and the meetings. */
async function drainRoom(roomId: string): Promise<void> {
	const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(roomId));
	await vi.waitFor(
		async () => {
			await runInDurableObject(stub, (_i, state) => state.storage.sql.exec("UPDATE outbox SET next_attempt_at = 0"));
			await runDurableObjectAlarm(stub);
			const left = await runInDurableObject(
				stub,
				(_i, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM outbox").one().n,
			);
			if (left > 0) throw new Error(`${left} changes wait in room ${roomId}`);
		},
		{ timeout: 5000, interval: 20 },
	);
}

/** Reads each blob under the prefixes, as the CLI does for a snapshot. */
async function readBlobs(prefixes: readonly string[]): Promise<Map<string, string>> {
	const blobs = new Map<string, string>();
	for (const prefix of prefixes) {
		for (const blob of (await owner.call("backups.list_blobs", { prefix })).blobs) {
			blobs.set(blob.key, (await owner.call("backups.read_blob", { key: blob.key })).content_base64);
		}
	}
	return blobs;
}

/**
 * Gives an object the hold of a rebuild that a different directory replaced: its alarm never ends that hold. A live
 * restore must not take the object for a part of a rebuild.
 */
async function staleHold(stub: DurableObjectStub): Promise<void> {
	await runInDurableObject(stub, (_i, state) => {
		state.storage.sql.exec("CREATE TABLE IF NOT EXISTS __backup_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		state.storage.sql.exec("INSERT OR REPLACE INTO __backup_state (key, value) VALUES ('hold', '20261101T000000Z')");
	});
}

describe("the restore of a team mailbox, a shared drive and a room", () => {
	it("puts a team mailbox back, and keeps its members as the directory has them now", async () => {
		const { team_mailbox: sales } = await owner.call("directory.create_team_mailbox", {
			display_name: "Sales",
			address: "sales@dock.test",
		});
		const member = { mailbox_id: sales.id, scopes: ["mail.read", "mail.modify"] as const };
		await owner.call("directory.add_team_mailbox_member", {
			...member,
			principal_id: ada.id,
			scopes: [...member.scopes],
		});
		await owner.call("mail.send", { to: ["sales@dock.test"], subject: "Lead", text: "A new customer" });
		await drainOutbox(owner.id);
		expect((await owner.call("backups.list_objects", { object_id: sales.id })).objects).toEqual([
			expect.objectContaining({ kind: "mailbox", id: sales.id, owner_id: null, has_children: false }),
		]);
		const snapshot = await exportAll(owner, "mailbox", sales.id);
		const blobs = await readBlobs([`mail/raw/${sales.id}/`]);
		expect(blobs.size).toBeGreaterThan(0);

		// After the snapshot: new mail comes, R2 loses the blob of the first message, and Cy becomes a member.
		await owner.call("mail.send", { to: ["sales@dock.test"], subject: "Later", text: "After the backup" });
		await drainOutbox(owner.id);
		for (const key of blobs.keys()) await env.BLOBS.delete(key);
		const cy = await createActor(owner, {
			kind: "human",
			display_name: "Cy",
			address: "cy@dock.test",
			password: PASSWORD,
		});
		await owner.call("directory.add_team_mailbox_member", {
			...member,
			principal_id: cy.id,
			scopes: [...member.scopes],
		});
		const access = { everyone_scopes: ["mail.read" as const], open_to_agents: true };
		await owner.call("directory.set_team_mailbox_access", { mailbox_id: sales.id, ...access });

		await restoreAll(owner, "mailbox", sales.id, snapshot);
		for (const [key, content] of blobs) await owner.call("backups.write_blob", { key, content_base64: content });

		const threads = (await ada.call("mail.list_threads", { mailbox_id: sales.id })).threads;
		expect(threads.map((thread) => thread.subject)).toEqual(["Lead"]);
		const thread = await ada.call("mail.get_thread", { mailbox_id: sales.id, thread_id: threads[0]?.id as string });
		expect(JSON.stringify(thread)).toContain("A new customer");
		// The members and the access of the organization are in the directory, so the restore does not change them.
		const listed = (await owner.call("directory.list_team_mailboxes", {})).team_mailboxes.find(
			(mailbox) => mailbox.id === sales.id,
		);
		expect(listed?.members.map((entry) => entry.principal_id).sort()).toEqual([ada.id, cy.id].sort());
		expect(listed).toMatchObject(access);
		expect((await cy.call("mail.list_threads", { mailbox_id: sales.id })).threads).toHaveLength(1);
	});

	it("puts a shared drive and its docs back, with the name and the members of the snapshot", async () => {
		const cy = await createActor(owner, {
			kind: "human",
			display_name: "Cy",
			address: "cy@dock.test",
			password: PASSWORD,
		});
		const { shared_drive: plans } = await owner.call("drive.create_shared_drive", {
			name: "Plans",
			members: [
				{ principal_id: owner.id, role: "manager" },
				{ principal_id: ada.id, role: "editor" },
			],
		});
		const file = (
			await ada.call("drive.upload_file", {
				space_id: plans.id,
				name: "brief.txt",
				mime_type: "text/plain",
				content_base64: base64("the brief"),
			})
		).item;
		const doc = await ada.call("docs.create", { space_id: plans.id, name: "Roadmap", markdown: "# Roadmap\n\nQ1\n" });
		const access = { space_id: plans.id, item_id: doc.item.id };
		await owner.call("drive.set_general_access", {
			...access,
			audience: "organization",
			role: "editor",
			open_to_agents: true,
		});
		// Two public docs. The first one closes after the snapshot, and the restore must not open it again.
		const [closed, kept] = await Promise.all(
			["Closed", "Kept"].map(async (name) => {
				const { item } = await owner.call("docs.create", { space_id: plans.id, name });
				const at = { space_id: plans.id, item_id: item.id };
				await owner.call("drive.set_general_access", { ...at, audience: "public" });
				return at;
			}),
		);
		const listed = await owner.call("backups.list_objects", { object_id: plans.id });
		expect(listed.objects).toEqual([expect.objectContaining({ kind: "drive", id: plans.id, has_children: true })]);
		const docs = await owner.call("backups.list_objects", { parent: `drive:${plans.id}` });
		expect(docs.objects.map((object) => object.id).sort()).toEqual(
			[doc.item.id, closed?.item_id, kept?.item_id].sort(),
		);
		const snapshot = {
			drive: await exportAll(owner, "drive", plans.id),
			document: await exportAll(owner, "document", doc.item.id),
		};
		const blobs = await readBlobs([`drive/${plans.id}/`]);

		// After the snapshot: a new name, Ada goes and Cy comes, the file is deleted and the doc changes.
		await owner.call("drive.update_shared_drive", { drive_id: plans.id, name: "Old plans" });
		await owner.call("drive.add_shared_drive_members", {
			drive_id: plans.id,
			members: [{ principal_id: cy.id, role: "viewer" }],
		});
		await owner.call("drive.set_shared_drive_access", { drive_id: plans.id, everyone_role: "viewer" });
		await owner.call("drive.set_general_access", { ...access, audience: "restricted" });
		await owner.call("drive.set_general_access", { ...(closed as typeof access), audience: "restricted" });
		await ada.call("docs.update", { space_id: plans.id, item_id: doc.item.id, markdown: "# Roadmap\n\nNothing\n" });
		await owner.call("drive.remove_shared_drive_member", { drive_id: plans.id, principal_id: ada.id });
		await owner.call("drive.trash_items", { space_id: plans.id, item_ids: [file.id] });
		await owner.call("drive.delete_items", { space_id: plans.id, item_ids: [file.id] });
		await drainDrive(plans.id);

		await restoreAll(owner, "drive", plans.id, snapshot.drive);
		await restoreAll(owner, "document", doc.item.id, snapshot.document, plans.id);
		const present = new Set(
			(await owner.call("backups.list_blobs", { prefix: `drive/${plans.id}/` })).blobs.map((blob) => blob.key),
		);
		const missing = [...blobs.keys()].filter((key) => !present.has(key));
		expect(missing.length).toBeGreaterThan(0);
		for (const key of missing)
			await owner.call("backups.write_blob", { key, content_base64: blobs.get(key) as string });

		const got = await owner.call("drive.get_shared_drive", { drive_id: plans.id });
		expect(got.shared_drive.name).toBe("Plans");
		expect(got.members.map((entry) => entry.principal_id).sort()).toEqual([owner.id, ada.id].sort());
		// The drive opened to everyone after the snapshot, and the doc closed after it.
		expect(got.shared_drive.everyone_role).toBeNull();
		expect((await cy.call("docs.get", access)).item.role).toBe("editor");
		const { general_access } = await owner.call("drive.list_permissions", access);
		expect(general_access).toMatchObject([{ open_to_agents: true, open_to_service_accounts: false }]);
		const audienceOf = async (at = access) =>
			(await owner.call("drive.list_permissions", at)).general_access.map((entry) => entry.audience);
		expect(await audienceOf(closed)).toEqual([]);
		expect(await audienceOf(kept)).toEqual(["public"]);
		// The index of the directory has the members of the snapshot: Ada sees the drive again, and Cy does not.
		const { results } = await env.DIRECTORY.prepare(
			"SELECT principal_id FROM shared_drive_members WHERE drive_id = ? ORDER BY principal_id",
		)
			.bind(plans.id)
			.all<{ principal_id: string }>();
		expect(results.map((row) => row.principal_id)).toEqual([owner.id, ada.id].sort());
		expect((await ada.call("drive.list_shared_drives", {})).shared_drives.map((entry) => entry.name)).toEqual([
			"Plans",
		]);
		expect((await cy.call("drive.list_shared_drives", {})).shared_drives).toEqual([]);
		const download = await ada.call("drive.download_file", { space_id: plans.id, item_id: file.id });
		expect(fromBase64(download.content_base64)).toBe("the brief");
		expect((await ada.call("docs.get", { space_id: plans.id, item_id: doc.item.id })).markdown).toBe(
			"# Roadmap\n\nQ1\n",
		);
	});

	it("keeps a change of the index of a shared drive that waited before the commit", async () => {
		const cy = await createActor(owner, {
			kind: "human",
			display_name: "Cy",
			address: "cy@dock.test",
			password: PASSWORD,
		});
		const { shared_drive: plans } = await owner.call("drive.create_shared_drive", {
			name: "Plans",
			members: [{ principal_id: owner.id, role: "manager" }],
		});
		const snapshot = await exportAll(owner, "drive", plans.id);
		// After the snapshot: Cy comes and goes. The write of the remove to the index failed: the row of Cy stays, and
		// its retry waits at the time of the commit.
		const members = { drive_id: plans.id, members: [{ principal_id: cy.id, role: "viewer" as const }] };
		await owner.call("drive.add_shared_drive_members", members);
		await owner.call("drive.remove_shared_drive_member", { drive_id: plans.id, principal_id: cy.id });
		await env.DIRECTORY.prepare(
			"INSERT INTO shared_drive_members (drive_id, principal_id, role) VALUES (?, ?, 'viewer')",
		)
			.bind(plans.id, cy.id)
			.run();
		await runInDurableObject(env.DRIVE_SPACE.get(env.DRIVE_SPACE.idFromName(plans.id)), (_i, state) => {
			state.storage.sql.exec(
				"INSERT INTO index_outbox (target, gen, attempts, next_attempt_at) VALUES (?, 1, 1, ?)",
				`member:${cy.id}`,
				Date.now() + 60_000,
			);
		});

		await restoreAll(owner, "drive", plans.id, snapshot);
		const { results } = await env.DIRECTORY.prepare("SELECT principal_id FROM shared_drive_members WHERE drive_id = ?")
			.bind(plans.id)
			.all<{ principal_id: string }>();
		expect(results.map((row) => row.principal_id)).toEqual([owner.id]);
		expect((await cy.call("drive.list_shared_drives", {})).shared_drives).toEqual([]);
	});

	it("puts a room back with its members of the snapshot, and gives a new message a new seq", async () => {
		const cy = await createActor(owner, {
			kind: "human",
			display_name: "Cy",
			address: "cy@dock.test",
			password: PASSWORD,
		});
		const { room } = await ada.call("chat.create_room", { kind: "private", name: "Launch", member_ids: [owner.id] });
		const first = await ada.call("chat.post_message", { room_id: room.id, text: "the launch date is in May" });
		await drainRoom(room.id);
		expect((await owner.call("backups.list_objects", { object_id: room.id })).objects).toEqual([
			expect.objectContaining({ kind: "chat_room", id: room.id, blob_prefixes: [`chat/${room.id}/`] }),
		]);
		const snapshot = await exportAll(owner, "chat_room", room.id);

		// After the snapshot: Cy joins, the owner leaves, an edit and a new message change the date.
		await ada.call("chat.add_members", { room_id: room.id, principal_ids: [cy.id] });
		await ada.call("chat.edit_message", {
			room_id: room.id,
			message_id: first.message.id,
			text: "the launch date is in July",
		});
		await owner.call("chat.remove_member", { room_id: room.id, principal_id: owner.id });
		const later = await ada.call("chat.post_message", { room_id: room.id, text: "the launch moves to June" });
		await drainRoom(room.id);
		const search = async (actor: Actor, query: string) =>
			(await actor.call("chat.search_messages", { query })).results.map((result) => result.message.text);
		expect(await search(ada, "June")).toEqual(["the launch moves to June"]);
		expect(await search(ada, "July")).toEqual(["the launch date is in July"]);

		const { commit } = await restoreAll(owner, "chat_room", room.id, snapshot);
		expect(commit.already_committed).toBe(false);
		await drainRoom(room.id);

		const texts = (await ada.call("chat.list_messages", { room_id: room.id })).messages.map((message) => message.text);
		expect(texts).toEqual(["the launch date is in May"]);
		// The search index of the organization has the messages of the snapshot only, with their text of the snapshot.
		expect(await search(ada, "June")).toEqual([]);
		expect(await search(ada, "July")).toEqual([]);
		expect(await search(ada, "May")).toEqual(["the launch date is in May"]);
		// The directory and the list of each member have the members of the snapshot.
		const { results } = await env.DIRECTORY.prepare(
			"SELECT principal_id FROM chat_members WHERE room_id = ? ORDER BY principal_id",
		)
			.bind(room.id)
			.all<{ principal_id: string }>();
		expect(results.map((row) => row.principal_id)).toEqual([owner.id, ada.id].sort());
		expect((await owner.call("chat.list_rooms", {})).rooms.map((entry) => entry.id)).toContain(room.id);
		expect((await cy.call("chat.list_rooms", {})).rooms.map((entry) => entry.id)).not.toContain(room.id);
		expect(await codeOf(cy.call("chat.list_messages", { room_id: room.id }))).toBe("not_found");
		// A new message never takes the seq of the message that the restore removed.
		const next = await ada.call("chat.post_message", { room_id: room.id, text: "the launch is in May again" });
		expect(next.message.seq).toBeGreaterThan(later.message.seq);
	});

	it("removes a member of the snapshot that is deleted now, and hands the room to a different owner", async () => {
		const cy = await createActor(owner, {
			kind: "human",
			display_name: "Cy",
			address: "cy@dock.test",
			password: PASSWORD,
		});
		const { room } = await cy.call("chat.create_room", {
			kind: "private",
			name: "Launch",
			member_ids: [owner.id, ada.id],
		});
		await cy.call("chat.post_message", { room_id: room.id, text: "hello" });
		await drainRoom(room.id);
		const snapshot = await exportAll(owner, "chat_room", room.id);

		// After the snapshot: a new name, and the delete of Cy, the owner, removes Cy from the room.
		await cy.call("chat.update_room", { room_id: room.id, name: "Renamed" });
		await drainRoom(room.id);
		await owner.call("directory.delete_principal", { principal_id: cy.id });
		const liveVersion = (await owner.call("chat.get_room", { room_id: room.id })).room.version;
		// The commit of a live restore ends a hold that an old rebuild left, and runs the work after a restore.
		await staleHold(env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(room.id)));

		await restoreAll(owner, "chat_room", room.id, snapshot);
		await drainRoom(room.id);

		const got = await owner.call("chat.get_room", { room_id: room.id });
		expect(got.room.name).toBe("Launch");
		expect(got.room.version).toBeGreaterThan(liveVersion);
		// Cy is deleted, so Cy leaves the room again, and the room has a different owner.
		expect(got.members.map((member) => member.principal_id).sort()).toEqual([owner.id, ada.id].sort());
		expect(got.members.some((member) => member.role === "owner")).toBe(true);
		const { results } = await env.DIRECTORY.prepare(
			"SELECT principal_id FROM chat_members WHERE room_id = ? ORDER BY principal_id",
		)
			.bind(room.id)
			.all<{ principal_id: string }>();
		expect(results.map((row) => row.principal_id)).toEqual([owner.id, ada.id].sort());
		// The list of a member has the name of the snapshot: the state of the restore has a stamp past the live stamp.
		expect((await ada.call("chat.list_rooms", {})).rooms.find((entry) => entry.id === room.id)?.name).toBe("Launch");
	});

	it("keeps the changes of the outbox that waited before the commit, also when a write of that time ends late", async () => {
		const dan = await createActor(owner, {
			kind: "human",
			display_name: "Dan",
			address: "dan@dock.test",
			password: PASSWORD,
		});
		const { room } = await ada.call("chat.create_room", { kind: "private", name: "Launch", member_ids: [owner.id] });
		await drainRoom(room.id);
		const snapshot = await exportAll(owner, "chat_room", room.id);

		// After the snapshot: Dan joins and leaves. The write of his leave to the index failed: the row of Dan stays,
		// and its retry waits in the outbox at the time of the commit.
		await ada.call("chat.add_members", { room_id: room.id, principal_ids: [dan.id] });
		await drainRoom(room.id);
		await dan.call("chat.remove_member", { room_id: room.id, principal_id: dan.id });
		await drainRoom(room.id);
		await env.DIRECTORY.prepare(
			"INSERT INTO chat_members (room_id, principal_id, role, last_read_seq) VALUES (?, ?, 'member', 0)",
		)
			.bind(room.id, dan.id)
			.run();
		const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(room.id));
		const waiting = await runInDurableObject(stub, (_i, state) => {
			state.storage.sql.exec(
				"INSERT INTO outbox (target, gen, attempts, next_attempt_at) VALUES (?, 1, 1, ?)",
				`member:${dan.id}`,
				Date.now() + 60_000,
			);
			return state.storage.sql.exec<{ target: string; gen: number }>("SELECT target, gen FROM outbox").toArray();
		});

		await restoreAll(owner, "chat_room", room.id, snapshot);
		// A write that started before the commit ends after it, and deletes the rows of its gen.
		await runInDurableObject(stub, (_i, state) => {
			for (const row of waiting) {
				state.storage.sql.exec("DELETE FROM outbox WHERE target = ? AND gen = ?", row.target, row.gen);
			}
		});
		await drainRoom(room.id);

		const { results } = await env.DIRECTORY.prepare(
			"SELECT principal_id FROM chat_members WHERE room_id = ? ORDER BY principal_id",
		)
			.bind(room.id)
			.all<{ principal_id: string }>();
		expect(results.map((row) => row.principal_id)).toEqual([owner.id, ada.id].sort());
		expect((await dan.call("chat.list_rooms", {})).rooms.map((entry) => entry.id)).not.toContain(room.id);
	});

	it("deletes no link preview picture during a restore, and deletes after it only the pictures that no message uses", async () => {
		const { room } = await ada.call("chat.create_room", { kind: "private", name: "Links", member_ids: [owner.id] });
		const { message } = await ada.call("chat.post_message", { room_id: room.id, text: "see https://example.com" });
		const picture = (name: string) => `chat/${room.id}/${message.id}/link-${name}`;
		const [written, present, later] = [picture("written"), picture("present"), picture("later")];
		const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(room.id));
		const setPictures = (keys: string[]) =>
			runInDurableObject(stub, (_i, state) => {
				const links = keys.map((key) => ({
					url: `https://example.com/${key}`,
					state: "ready",
					image: { key, width: 1, height: 1 },
				}));
				state.storage.sql.exec("UPDATE messages SET links_json = ? WHERE id = ?", JSON.stringify(links), message.id);
			});
		for (const key of [written, present]) await env.BLOBS.put(key, key);
		await setPictures([written, present]);
		await drainRoom(room.id);
		// An earlier restore of the room stopped after its start, so the snapshot has the mark of that start.
		await runInDurableObject(stub, (_i, state) => {
			state.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('restore_began_at', ?)", String(Date.now()));
		});
		const snapshot = await exportAll(owner, "chat_room", room.id);
		const blobs = await readBlobs([`chat/${room.id}/`]);

		// After the snapshot: the preview gets a new picture, and then none. The first delete went through for one
		// picture. The other deletes failed, and their retries wait in the outbox.
		await env.BLOBS.put(later, later);
		await setPictures([]);
		await env.BLOBS.delete(written);
		await runInDurableObject(stub, (_i, state) => {
			for (const key of [written, present, later]) {
				state.storage.sql.exec(
					"INSERT INTO outbox (target, gen, attempts, next_attempt_at) VALUES (?, 1, 1, ?)",
					`blob:${key}`,
					Date.now() + 60_000,
				);
			}
		});

		// The CLI writes only a blob that is not in R2. The outbox of the live room runs before the commit.
		await restoreAll(owner, "chat_room", room.id, snapshot, undefined, async () => {
			await owner.call("backups.write_blob", { key: written, content_base64: blobs.get(written) as string });
			await runInDurableObject(stub, (_i, state) => state.storage.sql.exec("UPDATE outbox SET next_attempt_at = 0"));
			await runDurableObjectAlarm(stub);
			expect(
				await Promise.all([written, present, later].map(async (key) => (await env.BLOBS.head(key)) !== null)),
			).toEqual([true, true, true]);
		});
		await drainRoom(room.id);
		expect(await (await env.BLOBS.get(written))?.text()).toBe(written);
		expect(await (await env.BLOBS.get(present))?.text()).toBe(present);
		expect(await env.BLOBS.head(later)).toBeNull();
	});

	it("deletes the pictures that wait again after a start of a restore that fails", async () => {
		const { room } = await ada.call("chat.create_room", { kind: "private", name: "Links", member_ids: [owner.id] });
		await drainRoom(room.id);
		const records = await exportAll(owner, "chat_room", room.id);
		const key = `chat/${room.id}/cmsg_gone/link-gone`;
		await env.BLOBS.put(key, "gone");
		const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(room.id));
		// A delete of a picture failed, and its retry waits for the alarm.
		await runInDurableObject(stub, async (_i, state) => {
			state.storage.sql.exec(
				"INSERT INTO outbox (target, gen, attempts, next_attempt_at) VALUES (?, 1, 1, ?)",
				`blob:${key}`,
				Date.now() + 60_000,
			);
			await state.storage.setAlarm(Date.now() + 60_000);
		});
		const ddl = records.find((record) => record.t === "ddl") as Record_ & {
			items: InputOf<"backups.restore_begin">["ddl"];
		};
		const newer = owner.call("backups.restore_begin", {
			kind: "chat_room",
			id: room.id,
			snapshot_id: "20261204T000000Z",
			schema_version: 999,
			ddl: ddl.items,
		});
		expect(await codeOf(newer)).toBe("conflict");
		await drainRoom(room.id);
		expect(await env.BLOBS.head(key)).toBeNull();

		// A restore that stopped long ago: rows that the room refuses do not start its pause again.
		await env.BLOBS.put(key, "gone");
		await runInDurableObject(stub, async (_i, state) => {
			state.storage.sql.exec(
				"INSERT INTO outbox (target, gen, attempts, next_attempt_at) VALUES (?, 1, 1, ?)",
				`blob:${key}`,
				Date.now() + 60_000,
			);
			state.storage.sql.exec(
				"INSERT INTO meta (key, value) VALUES ('restore_began_at', ?)",
				String(Date.now() - 2 * 86_400_000),
			);
			await state.storage.setAlarm(Date.now() + 60_000);
		});
		const stale = owner.call("backups.restore_rows", {
			restore_id: "rst_old",
			kind: "chat_room",
			id: room.id,
			seq: 1,
			records: [],
		});
		expect(await codeOf(stale)).toBe("not_found");
		await drainRoom(room.id);
		expect(await env.BLOBS.head(key)).toBeNull();
	});

	it("keeps the live rule of who can send in the room of a meeting: the meeting owns it", async () => {
		const { room } = await ada.call("chat.create_room", { kind: "private", name: "Call", member_ids: [owner.id] });
		const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(room.id));
		const setRule = (send: string, rev: number) =>
			runInDurableObject(stub, (_i, state) => {
				state.storage.sql.exec(
					"UPDATE room SET meeting_code = 'mtg-code', meeting_send = ?, meeting_host_id = ?, meeting_send_rev = ?",
					send,
					ada.id,
					rev,
				);
			});
		await setRule("everyone", 1);
		await drainRoom(room.id);
		const snapshot = await exportAll(owner, "chat_room", room.id);
		// After the snapshot, the host lets only the host send.
		await setRule("host", 2);

		await restoreAll(owner, "chat_room", room.id, snapshot);
		await drainRoom(room.id);
		expect((await owner.call("chat.get_room", { room_id: room.id })).room.can_post).toBe(false);
		expect((await ada.call("chat.get_room", { room_id: room.id })).room.can_post).toBe(true);
		expect(await codeOf(owner.call("chat.post_message", { room_id: room.id, text: "me too" }))).toBe("forbidden");
	});

	it("gives the Drive grants of the files of the snapshot again, and removes the grants of later files", async () => {
		const { room } = await ada.call("chat.create_room", { kind: "private", name: "Files", member_ids: [owner.id] });
		const upload = async (name: string) =>
			(await ada.call("drive.upload_file", { name, content_base64: base64(name) })).item;
		const grants = async (itemId: string) =>
			(await ada.call("drive.list_permissions", { item_id: itemId })).room_grants.map((grant) => grant.room_id);
		const kept = await upload("kept.txt");
		const later = await upload("later.txt");
		const first = await ada.call("chat.post_message", { room_id: room.id, text: "a file", file_ids: [kept.id] });
		await drainRoom(room.id);
		const snapshot = await exportAll(owner, "chat_room", room.id);

		// After the snapshot: the message of the first file is deleted, and a message has a different file.
		await ada.call("chat.delete_message", { room_id: room.id, message_id: first.message.id });
		await ada.call("chat.post_message", { room_id: room.id, text: "a later file", file_ids: [later.id] });
		await drainRoom(room.id);
		expect([await grants(kept.id), await grants(later.id)]).toEqual([[], [room.id]]);

		await restoreAll(owner, "chat_room", room.id, snapshot);
		await drainRoom(room.id);
		expect([await grants(kept.id), await grants(later.id)]).toEqual([[room.id], []]);
	});

	it("ends the call of the snapshot and the live call of a room, and cancels their meetings", async () => {
		fakeRealtime();
		const meeting = async (code: string) =>
			((await (await withEnv({}, meetCallPath(code))).json()) as { status: string }).status;
		const callOf = async (roomId: string) =>
			(await ada.call("chat.start_call", { room_id: roomId })).message.call?.code as string;
		// The snapshot of the first room has an open call. The call of the second room starts after its snapshot.
		const { room: first } = await ada.call("chat.create_room", { kind: "private", name: "Standup" });
		const old = await callOf(first.id);
		await drainRoom(first.id);
		const { room: second } = await ada.call("chat.create_room", { kind: "private", name: "Review" });
		const snapshots = {
			first: await exportAll(owner, "chat_room", first.id),
			second: await exportAll(owner, "chat_room", second.id),
		};
		const live = await callOf(second.id);
		await drainRoom(second.id);
		expect([await meeting(old), await meeting(live)]).toEqual(["open", "open"]);

		await restoreAll(owner, "chat_room", first.id, snapshots.first);
		await restoreAll(owner, "chat_room", second.id, snapshots.second);
		await drainRoom(first.id);
		await drainRoom(second.id);
		expect([await meeting(old), await meeting(live)]).toEqual(["cancelled", "cancelled"]);
		// Neither room has an open call, so a start makes a new call.
		expect(await callOf(first.id)).not.toBe(old);
		expect(await callOf(second.id)).not.toBe(live);
	});

	it("refuses a deleted shared drive and a deleted room, and changes nothing", async () => {
		const { shared_drive: old } = await owner.call("drive.create_shared_drive", {
			name: "Old",
			members: [{ principal_id: owner.id, role: "manager" }],
		});
		const { room } = await owner.call("chat.create_room", { kind: "public", name: "Old room" });
		const drive = await exportAll(owner, "drive", old.id);
		const chat = await exportAll(owner, "chat_room", room.id);
		await owner.call("drive.delete_shared_drive", { drive_id: old.id });
		await owner.call("chat.delete_room", { room_id: room.id });
		await drainRoom(room.id);
		expect(await codeOf(owner.call("backups.list_objects", { object_id: old.id }))).toBe("not_found");
		expect(await codeOf(owner.call("backups.list_objects", { object_id: room.id }))).toBe("not_found");
		expect(await codeOf(restoreAll(owner, "drive", old.id, drive))).toBe("conflict");
		expect(await codeOf(restoreAll(owner, "chat_room", room.id, chat))).toBe("not_found");
		// The index gets a delete through the outbox, so it can be behind. The object refuses the restore itself.
		await env.DIRECTORY.prepare("UPDATE shared_drives SET deleted_at = NULL WHERE id = ?").bind(old.id).run();
		await env.DIRECTORY.prepare(
			`INSERT INTO chat_rooms (id, kind, name, name_key, topic, created_at, created_by_json, member_count, last_seq,
			activity_at, version) VALUES (?, 'public', 'Old room', 'old room', '', 0, '{}', 1, 0, 0, 1)`,
		)
			.bind(room.id)
			.run();
		expect(await codeOf(restoreAll(owner, "drive", old.id, drive))).toBe("conflict");
		expect(await codeOf(restoreAll(owner, "chat_room", room.id, chat))).toBe("conflict");
		// A hold that an old rebuild left does not make a live restore a part of a rebuild.
		await staleHold(env.DRIVE_SPACE.get(env.DRIVE_SPACE.idFromName(old.id)));
		await staleHold(env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(room.id)));
		expect(await codeOf(restoreAll(owner, "drive", old.id, drive))).toBe("conflict");
		expect(await codeOf(restoreAll(owner, "chat_room", room.id, chat))).toBe("conflict");
		expect(await codeOf(owner.call("backups.list_objects", { object_id: old.id, principal_id: ada.id }))).toBe(
			"invalid",
		);
	});
});

describe("the undelete of a person or an agent", () => {
	/** The audit lines that the Worker wrote while `run` ran. */
	async function auditLines(run: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
		const spy = vi.spyOn(console, "log");
		try {
			await run();
			return spy.mock.calls
				.map(([line]) => (typeof line === "string" && line.startsWith("{") ? JSON.parse(line) : null))
				.filter((line): line is Record<string, unknown> => line?.audit === true);
		} finally {
			spy.mockRestore();
		}
	}

	/** The addresses of a principal, the primary first, and its directory state. */
	async function directoryState(id: string) {
		const row = await env.DIRECTORY.prepare("SELECT deleted_at, archived_at FROM principals WHERE id = ?")
			.bind(id)
			.first<{ deleted_at: string | null; archived_at: string | null }>();
		const { results } = await env.DIRECTORY.prepare(
			"SELECT address FROM addresses WHERE principal_id = ? ORDER BY is_primary DESC, address",
		)
			.bind(id)
			.all<{ address: string }>();
		return {
			deleted: row?.deleted_at !== null,
			archived: row?.archived_at !== null,
			addresses: results.map((r) => r.address),
		};
	}

	it("brings back a deleted person with the addresses of a snapshot, and the snapshot rolls the data back", async () => {
		const cy = await createActor(owner, {
			kind: "human",
			display_name: "Cy Young",
			address: "cy@dock.test",
			password: PASSWORD,
		});
		for (const alias of ["c.young@dock.test", "cyrus@dock.test"]) {
			await owner.call("directory.add_mailbox_alias", { mailbox_id: cy.id, address: alias });
		}
		await owner.call("mail.send", { to: ["cy@dock.test"], subject: "Budget", text: "The numbers for Q1" });
		await drainOutbox(owner.id);
		await cy.call("drive.upload_file", { name: "notes.txt", mime_type: "text/plain", content_base64: base64("notes") });
		await cy.call("calendar.create_event", event("Standup"));
		const shared = await owner.call("drive.create_shared_drive", {
			name: "Design",
			members: [
				{ principal_id: owner.id, role: "manager" },
				{ principal_id: cy.id, role: "editor" },
			],
		});
		const snapshot = {
			mailbox: await exportAll(owner, "mailbox", cy.id),
			drive: await exportAll(owner, "drive", cy.id),
			calendar: await exportAll(owner, "calendar", cy.id),
		};
		await owner.call("mail.send", { to: ["cy@dock.test"], subject: "Later", text: "After the backup" });
		await drainOutbox(owner.id);
		await cy.call("drive.upload_file", { name: "later.txt", mime_type: "text/plain", content_base64: base64("later") });
		await cy.call("calendar.create_event", event("Retro"));

		await owner.call("directory.delete_principal", { principal_id: cy.id });
		const begin = { kind: "mailbox" as const, id: cy.id, snapshot_id: "s", schema_version: 0, ddl: [] };
		expect(await codeOf(owner.call("backups.restore_begin", begin))).toBe("conflict");

		// A Worker from before the passkeys left them after the delete.
		await env.DIRECTORY.prepare(
			`INSERT INTO passkeys (id, principal_id, credential_id, public_key, algorithm, sign_count, name, created_at)
			VALUES ('pky_01JD0000000000000000000000', ?, 'old', 'old', -7, 0, 'Old phone', '2026-01-01T00:00:00.000Z')`,
		)
			.bind(cy.id)
			.run();

		// The aliases come back in one insert, after the update of the same transaction. The audit line names the
		// addresses: mail to them arrives at once.
		const lines = await auditLines(async () => {
			const undo = await owner.call("backups.undelete_principal", {
				principal_id: cy.id,
				primary_address: "Cy@Dock.test",
				aliases: ["c.young@dock.test", "cyrus@dock.test"],
			});
			expect(undo).toEqual({ principal_id: cy.id, undeleted: true });
		});
		expect(lines).toContainEqual(
			expect.objectContaining({
				op: "backups.undelete_principal",
				actor: owner.id,
				target: `${cy.id}:cy@dock.test,c.young@dock.test,cyrus@dock.test`,
				result: "ok",
			}),
		);
		expect(await directoryState(cy.id)).toEqual({
			deleted: false,
			archived: true,
			addresses: ["cy@dock.test", "c.young@dock.test", "cyrus@dock.test"],
		});
		expect((await owner.call("account.list_passkeys", { principal_id: cy.id })).passkeys).toEqual([]);
		// A second call changes nothing.
		expect(
			(await owner.call("backups.undelete_principal", { principal_id: cy.id, primary_address: "cy@dock.test" }))
				.undeleted,
		).toBe(false);
		// The delete revoked the token, and it stays revoked. The person signs in after the restore with a new password.
		expect(await codeOf(cy.call("mail.list_threads", {}))).toBe("unauthenticated");
		// While archived, the person gets mail at an alias.
		await owner.call("mail.send", { to: ["cyrus@dock.test"], subject: "Alias", text: "To the alias" });
		await drainOutbox(owner.id);
		await owner.call("directory.restore_principal", { principal_id: cy.id });
		// The old password does not come back: the person needs a new one.
		await expect(signIn("cy@dock.test")).rejects.toThrow(/sign-in failed/);
		await owner.call("account.set_password", { principal_id: cy.id, password: PASSWORD });
		const person = sessionApi(await signIn("cy@dock.test"));

		// The data was not erased: it comes back as it was at the delete, with the mail after the snapshot.
		const subjects = async () => (await person("mail.list_threads", {})).threads.map((thread) => thread.subject).sort();
		expect(await subjects()).toEqual(["Alias", "Budget", "Later"]);
		const files = async () => (await person("drive.list_items", {})).items.map((item) => item.name).sort();
		const titles = async () =>
			(
				await person("calendar.list_events", { time_min: "2027-03-01T00:00:00Z", time_max: "2027-03-02T00:00:00Z" })
			).events
				.map((item) => item.title)
				.sort();
		expect(await files()).toEqual(["later.txt", "notes.txt"]);
		expect(await titles()).toEqual(["Retro", "Standup"]);
		// The delete left the membership of the shared drive, so it works again.
		expect((await person("drive.list_shared_drives", {})).shared_drives.map((drive) => drive.id)).toContain(
			shared.shared_drive.id,
		);

		// A restore of the snapshot rolls the mail, the drive and the calendar back to the time of the snapshot.
		for (const kind of ["mailbox", "drive", "calendar"] as const) await restoreAll(owner, kind, cy.id, snapshot[kind]);
		expect(await subjects()).toEqual(["Budget"]);
		expect(await files()).toEqual(["notes.txt"]);
		expect(await titles()).toEqual(["Standup"]);
	});

	it("refuses an address that a different mailbox has, an agent without its sponsor, and an address it cannot hold", async () => {
		const undelete = (input: Omit<InputOf<"backups.undelete_principal">, "aliases"> & { aliases?: string[] }) =>
			owner.call("backups.undelete_principal", input as InputOf<"backups.undelete_principal">);
		expect(
			await codeOf(undelete({ principal_id: "prn_01JD0000000000000000000000", primary_address: "x@dock.test" })),
		).toBe("not_found");
		// A principal that is not deleted does not change.
		expect((await undelete({ principal_id: ada.id, primary_address: "other@dock.test" })).undeleted).toBe(false);
		expect((await directoryState(ada.id)).addresses).toEqual(["ada@dock.test"]);

		const cy = await createActor(owner, {
			kind: "human",
			display_name: "Cy",
			address: "cy@dock.test",
			password: PASSWORD,
		});
		await owner.call("directory.delete_principal", { principal_id: cy.id });
		await createActor(owner, { kind: "human", display_name: "Cy Two", address: "cy@dock.test", password: PASSWORD });
		expect(await codeOf(undelete({ principal_id: cy.id, primary_address: "cy@dock.test" }))).toBe("conflict");
		// The alias is free, but the primary is not: nothing changes.
		expect(
			await codeOf(undelete({ principal_id: cy.id, primary_address: "cy@dock.test", aliases: ["cy.one@dock.test"] })),
		).toBe("conflict");
		expect(await directoryState(cy.id)).toEqual({ deleted: true, archived: true, addresses: [] });
		expect(await codeOf(undelete({ principal_id: cy.id, primary_address: "cy@other.test" }))).toBe("invalid");
		// A primary address with a +tag is refused, as at a create.
		expect(await codeOf(undelete({ principal_id: cy.id, primary_address: "cy+x@dock.test" }))).toBe("invalid");
		expect(
			await codeOf(undelete({ principal_id: cy.id, primary_address: "cy1@dock.test", aliases: ["CY1+x@dock.test"] })),
		).toBe("invalid");
		// An alias has the form of `directory.add_mailbox_alias`, so `directory.remove_mailbox_alias` can remove it.
		expect(
			await codeOf(undelete({ principal_id: cy.id, primary_address: "cy1@dock.test", aliases: ["a/b@dock.test"] })),
		).toBe("invalid");
		expect(await directoryState(cy.id)).toEqual({ deleted: true, archived: true, addresses: [] });

		// An agent or a service account comes back only after its sponsor, as a delete goes the other way.
		const { principal: service } = await owner.call("directory.create_service_account", {
			display_name: "CI",
			address: "ci@dock.test",
			sponsor_id: ada.id,
		});
		await owner.call("directory.delete_principal", { principal_id: service.id });
		await owner.call("directory.delete_principal", { principal_id: bot.id });
		await owner.call("directory.delete_principal", { principal_id: ada.id });
		expect(await codeOf(undelete({ principal_id: bot.id, primary_address: "bot@dock.test" }))).toBe("conflict");
		const serviceRefusal = await undelete({ principal_id: service.id, primary_address: "ci@dock.test" }).catch(
			(error: unknown) => String(error),
		);
		expect(serviceRefusal).toMatch(/sponsor of this service account is deleted/);
		// The update checks the sponsor in its SQL too, for a sponsor that a parallel call deletes after the read.
		const row = await env.DIRECTORY.prepare("SELECT id, display_name, deleted_at FROM principals WHERE id = ?")
			.bind(bot.id)
			.first<{ id: string; display_name: string; deleted_at: string }>();
		expect(await undeletePrincipal(env.DIRECTORY, row as NonNullable<typeof row>, ["bot@dock.test"])).toBe(false);
		expect(await directoryState(bot.id)).toEqual({ deleted: true, archived: true, addresses: [] });
		await undelete({ principal_id: ada.id, primary_address: "ada@dock.test" });
		expect((await undelete({ principal_id: bot.id, primary_address: "bot@dock.test" })).undeleted).toBe(true);
		expect(await directoryState(bot.id)).toEqual({ deleted: false, archived: true, addresses: ["bot@dock.test"] });
		// The undelete of a service account is in its activity log.
		expect((await undelete({ principal_id: service.id, primary_address: "ci@dock.test" })).undeleted).toBe(true);
		const activity = await vi.waitFor(async () => {
			const page = await owner.call("directory.list_service_account_activity", { principal_id: service.id });
			expect(page.entries.map((entry) => entry.operation)).toContain("backups.undelete_principal");
			return page;
		});
		expect(activity.entries.find((entry) => entry.operation === "backups.undelete_principal")).toMatchObject({
			surface: "admin",
		});
	});

	it("refuses a principal whose data the erase layer erased, also when the erase comes after the read", async () => {
		const dee = await createActor(owner, {
			kind: "human",
			display_name: "Dee",
			address: "dee@dock.test",
			password: PASSWORD,
		});
		await owner.call("directory.delete_principal", { principal_id: dee.id });
		// The erase layer is not built yet. It sets `erased_at` on the deleted row first, then erases the data.
		const erase = () =>
			env.DIRECTORY.prepare("UPDATE principals SET erased_at = ? WHERE id = ?")
				.bind("2026-12-09T00:00:00.000Z", dee.id)
				.run();
		// The row as the handler reads it, before the erase.
		const row = await env.DIRECTORY.prepare("SELECT id, display_name, deleted_at FROM principals WHERE id = ?")
			.bind(dee.id)
			.first<{ id: string; display_name: string; deleted_at: string }>();
		await erase();
		// The update checks the erase in its SQL, for an erase between the read and the update.
		expect(await undeletePrincipal(env.DIRECTORY, row as NonNullable<typeof row>, ["dee@dock.test"])).toBe(false);
		expect(await directoryState(dee.id)).toEqual({ deleted: true, archived: true, addresses: [] });
		const refusal = await owner
			.call("backups.undelete_principal", { principal_id: dee.id, primary_address: "dee@dock.test" })
			.catch((error: unknown) => error);
		expect(refusal).toMatchObject({ code: "conflict" });
		expect(String(refusal)).toMatch(/was erased at 2026-12-09T00:00:00\.000Z\. An undelete cannot bring it back/);
		// The list of a backup tells the CLI, so it stops before it asks.
		const listed = await owner.call("backups.list_objects", { principal_id: dee.id });
		expect(listed.owners[0]).toMatchObject({ id: dee.id, deleted: true, erased: true });
		expect(await directoryState(dee.id)).toEqual({ deleted: true, archived: true, addresses: [] });
	});
});

describe("the blobs of a backup", () => {
	it("reads and writes only the blobs of an object of the registry, in parts", async () => {
		expect(await codeOf(owner.call("backups.list_blobs", { prefix: "secrets/" }))).toBe("invalid");
		expect(await codeOf(owner.call("backups.read_blob", { key: "secrets/a" }))).toBe("invalid");
		expect(await codeOf(owner.call("backups.write_blob", { key: "drive/../x", content_base64: "" }))).toBe("invalid");
		const key = `drive/${ada.id}/itm_x/ver_x`;
		await owner.call("backups.write_blob", { key, content_base64: base64("0123456789") });
		const part = await owner.call("backups.read_blob", { key, offset: 3, length: 4 });
		expect(part).toMatchObject({ size: 10, offset: 3, untrusted: true });
		expect(fromBase64(part.content_base64)).toBe("3456");
		expect(fromBase64((await owner.call("backups.read_blob", { key, offset: 10 })).content_base64)).toBe("");
		expect(await codeOf(owner.call("backups.read_blob", { key, offset: 11 }))).toBe("invalid");
		// The parts of one download are of one version: a blob that changed after the first part gets a conflict.
		expect((await owner.call("backups.read_blob", { key, offset: 4, etag: part.etag })).size).toBe(10);
		await owner.call("backups.write_blob", { key, content_base64: base64("changed") });
		expect(await codeOf(owner.call("backups.read_blob", { key, offset: 4, etag: part.etag }))).toBe("conflict");

		// A restore writes only the blobs of an object that it can put back.
		const write = (blobKey: string) => owner.call("backups.write_blob", { key: blobKey, content_base64: base64("x") });
		// The custom emoji and the feedback come back only with a rebuild. A room, a team mailbox and a shared drive
		// must exist and not be deleted.
		expect(await codeOf(write("chat/emoji/x"))).toBe("invalid");
		expect(await codeOf(write("feedback/x"))).toBe("invalid");
		expect(await codeOf(write("chat/rm_01JC0000000000000000000000/x"))).toBe("not_found");
		const room = await ada.call("chat.create_room", { name: "Blobs", kind: "public" });
		await owner.call("backups.write_blob", { key: `chat/${room.room.id}/x`, content_base64: base64("x") });
		const team = await owner.call("directory.create_team_mailbox", {
			display_name: "Sales",
			address: "sales@dock.test",
		});
		await owner.call("backups.write_blob", { key: `mail/raw/${team.team_mailbox.id}/x`, content_base64: base64("x") });
		expect(await codeOf(write("drive/drv_01JC0000000000000000000000/x"))).toBe("invalid");
		expect(await codeOf(write("document/itm_x/x"))).toBe("invalid");
		// The blob of a doc goes only to a doc that the drive names, after the restore of the drive.
		expect(
			await codeOf(owner.call("backups.write_blob", { key: "document/itm_x/x", content_base64: "", drive_id: ada.id })),
		).toBe("not_found");
		const doc = await ada.call("docs.create", { name: "Plan", markdown: "# Plan" });
		await owner.call("backups.write_blob", { key: `document/${doc.item.id}/x`, content_base64: "", drive_id: ada.id });
		expect(
			await codeOf(
				owner.call("backups.write_blob", { key: `document/${doc.item.id}/x`, content_base64: "", drive_id: bot.id }),
			),
		).toBe("not_found");
		// A restored blob has the content type that the product gives it.
		await owner.call("backups.write_blob", { key: `mail/raw/${ada.id}/m`, content_base64: base64("x") });
		expect((await env.BLOBS.head(`mail/raw/${ada.id}/m`))?.httpMetadata?.contentType).toBe("message/rfc822");
		await owner.call("directory.delete_principal", { principal_id: bot.id });
		expect(await codeOf(write(`drive/${bot.id}/x`))).toBe("conflict");
	});
});

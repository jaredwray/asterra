// A fake instance with the backup operations behind ctx.fetch, for the tests of the backup commands.

export const TOKEN = "ast_secret_token_value_0123456789";
export const ADA = "prn_ada";

export interface Call {
	method: string;
	path: string;
	input: Record<string, unknown>;
}

/**
 * A fake instance with the backup operations: one person with a mailbox, a drive with one doc, and a calendar. With
 * `shared`, it also has a team mailbox, a shared drive with one doc, and a room.
 */
export function fakeInstance(options: { shared?: boolean } = {}) {
	const shared = options.shared === true;
	// The team mailbox, the shared drive and the room, and the ones that the instance has as deleted now.
	const sharedObjects = shared ? ["mailbox:tmb_ops", "drive:drv_fin", "chat_room:rm_gen"] : [];
	const deletedShared = new Set<string>();
	// An instance of an older release: it ignores `object_id`, and lists each object.
	const release = { ignoresObjectId: false };
	const calls: Call[] = [];
	const failures = new Map<string, number[]>();
	// Listed, but deleted before the copy: the export or the read gives 404.
	const vanished = new Set<string>();
	// Objects that change after their first page, and how many more times. A page with a cursor then gets a conflict.
	const changing = new Map<string, number>();
	// Principals that the instance has as deleted, and the undelete calls.
	const deleted = new Set<string>();
	const undeletes: { principal_id: string; primary_address: unknown; aliases: unknown }[] = [];
	// The saved mail domains: an undelete refuses an address on a different domain, as the instance does.
	const mailDomains = new Set(["example.com"]);
	// More people with no data, as the instance lists them: for example a new account with the address of a deleted one.
	const extraOwners = new Map<
		string,
		{ id: string; kind: string; name: string; addresses: string[]; deleted: boolean; erased?: boolean }
	>();
	// Blobs that change after their first part: the new version.
	const changeAfterFirstPart = new Map<string, { bytes: Buffer; etag: string }>();
	const blobs = new Map<string, { bytes: Buffer; etag: string }>([
		[`mail/raw/${ADA}/m1`, { bytes: Buffer.from("From: a\r\n\r\nsecret mail body"), etag: "e1" }],
		[`drive/${ADA}/itm_1/ver_1`, { bytes: Buffer.alloc(9 * 1024 * 1024, 7), etag: "e2" }],
		...(shared
			? ([
					["mail/raw/tmb_ops/m1", { bytes: Buffer.from("From: b\r\n\r\nteam mail"), etag: "e3" }],
					["drive/drv_fin/itm_2/ver_1", { bytes: Buffer.from("budget"), etag: "e4" }],
					["document/itm_fdoc/v1", { bytes: Buffer.from("doc state"), etag: "e5" }],
					["chat/rm_gen/f1", { bytes: Buffer.from("chat file"), etag: "e6" }],
				] as const)
			: []),
	]);
	const rows = (table: string, count: number) => ({
		t: "rows",
		table,
		columns: ["id", "text"],
		rows: Array.from({ length: count }, (_, i) => [i, `${table} row ${i} secret`]),
	});
	// The directory has the addresses of Ada while she is not deleted, as the instance does.
	const addressRows = () => ({
		t: "rows",
		table: "addresses",
		columns: ["address", "principal_id", "is_primary", "created_at"],
		rows: [
			...(deleted.has(ADA)
				? []
				: [
						["a.lovelace@example.com", ADA, 0, "2026-01-01"],
						["ada@example.com", ADA, 1, "2026-01-01"],
					]),
			["bob@example.com", "prn_bob", 1, "2026-01-01"],
			...[...extraOwners.values()].flatMap((owner) =>
				owner.addresses.map((address, index) => [address, owner.id, index === 0 ? 1 : 0, "2026-01-01"]),
			),
		],
	});
	// The directory rows of the team mailbox, the shared drives and the rooms. A deleted shared drive and two rooms
	// have the same name as a different object.
	const sharedRows = () =>
		shared
			? [
					{ t: "rows", table: "team_mailboxes", columns: ["id", "address"], rows: [["tmb_ops", "ops@example.com"]] },
					{
						t: "rows",
						table: "shared_drives",
						columns: ["id", "name", "deleted_at"],
						rows: [
							["drv_old", "Finance", 1],
							["drv_fin", "Finance", null],
						],
					},
					{
						t: "rows",
						table: "chat_rooms",
						columns: ["id", "kind", "name"],
						rows: [
							["rm_gen", "public", "General"],
							["rm_r1", "public", "Random"],
							["rm_r2", "private", "random"],
							["rm_dm", "dm", null],
						],
					},
				]
			: [];
	const records = (kind: string, id: string) => [
		{ t: "header", format: 1, kind, id, schema_version: 3, exported_at: "2026-12-04T00:00:00.000Z" },
		{
			t: "ddl",
			items: [{ type: "table", name: "t", tbl_name: "t", sql: "CREATE TABLE t (id INTEGER PRIMARY KEY, text TEXT)" }],
		},
		rows("t", kind === "mailbox" ? 40 : 2),
		...(kind === "directory" ? [addressRows(), ...sharedRows()] : []),
		{
			t: "end",
			tables: {
				t: kind === "mailbox" ? 40 : 2,
				...(kind === "directory"
					? {
							addresses: addressRows().rows.length,
							...Object.fromEntries(sharedRows().map((record) => [record.table, record.rows.length])),
						}
					: {}),
			},
		},
	];
	const object = (kind: string, id: string, extra: Record<string, unknown> = {}) => ({
		kind,
		id,
		owner_id: kind === "directory" ? null : ADA,
		parent: null,
		has_children: false,
		blob_prefixes:
			kind === "mailbox"
				? [`mail/raw/${id}/`]
				: kind === "drive"
					? [`drive/${id}/`]
					: kind === "chat_room"
						? [`chat/${id}/`]
						: kind === "document" && id !== "itm_doc"
							? [`document/${id}/`]
							: [],
		...extra,
	});
	const sharedObject = (key: string) => {
		const [kind, id] = key.split(":") as [string, string];
		return object(kind, id, { owner_id: null, has_children: kind === "drive" });
	};
	const restores: { kind: string; id: string; seqs: number[]; committed: boolean; driveId?: unknown }[] = [];
	const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
		new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
	/** The blob keys that the next start of a restore deletes. */
	const deleteAtBegin = new Set<string>();
	const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		const headers = init?.headers as Record<string, string>;
		if (headers.authorization !== `Bearer ${TOKEN}`) return json({ code: "unauthenticated" }, 401);
		const body = method === "GET" ? Object.fromEntries(url.searchParams) : JSON.parse(String(init?.body ?? "{}"));
		calls.push({ method, path: url.pathname, input: body });
		const failing = failures.get(url.pathname);
		const status = failing?.shift();
		if (status !== undefined)
			return json({ code: "internal", detail: "boom" }, status, status === 429 ? { "retry-after": "2" } : {});
		const path = url.pathname;
		if (path === "/api/v1/backups/instance") {
			return json({
				format_version: 1,
				d1_migrations: ["0001_a.sql"],
				encryption_key_id: "k1",
				kinds: [],
				excluded: [],
			});
		}
		if (path === "/api/v1/backups/objects") {
			if (body.parent === "drive:drv_fin") {
				return json({
					objects: [object("document", "itm_fdoc", { parent: "drive:drv_fin", owner_id: null })],
					owners: [],
					next_cursor: null,
				});
			}
			if (body.object_id !== undefined && !release.ignoresObjectId) {
				const key = sharedObjects.find((entry) => entry.endsWith(`:${body.object_id}`));
				if (!key || deletedShared.has(String(body.object_id))) return json({ code: "not_found" }, 404);
				return json({ objects: [sharedObject(key)], owners: [], next_cursor: null });
			}
			if (body.parent === `drive:${ADA}`) {
				return json({
					objects: [object("document", "itm_doc", { parent: `drive:${ADA}` })],
					owners: [],
					next_cursor: null,
				});
			}
			const owners = [
				{
					id: ADA,
					kind: "human",
					name: "Ada",
					addresses: deleted.has(ADA) ? [] : ["ada@example.com"],
					deleted: deleted.has(ADA),
				},
				...extraOwners.values(),
			];
			const extra = extraOwners.get(String(body.principal_id));
			if (extra) return json({ objects: [], owners: [extra], next_cursor: null });
			const mine = ["mailbox", "drive", "calendar", "principal"].map((kind) =>
				object(kind, ADA, { has_children: kind === "drive" }),
			);
			if (body.principal_id === ADA) return json({ objects: mine, owners, next_cursor: null });
			if (body.cursor === undefined)
				return json({ objects: [object("directory", "directory")], owners: [], next_cursor: "p2" });
			return json({ objects: [...mine, ...sharedObjects.map(sharedObject)], owners, next_cursor: null });
		}
		if (path === "/api/v1/backups/objects/export") {
			if (vanished.has(`${body.kind}:${body.id}`)) return json({ code: "not_found" }, 404);
			const left = changing.get(`${body.kind}:${body.id}`) ?? 0;
			if (body.cursor !== undefined && left > 0 && body.allow_changes !== true) {
				changing.set(`${body.kind}:${body.id}`, left - 1);
				return json({ code: "conflict", detail: "The object changed during its export." }, 409);
			}
			const all = records(body.kind, body.id);
			// Two pages: the header and the schema, then the rest.
			if (body.cursor === undefined) return json({ records: all.slice(0, 2), next_cursor: "c1", untrusted: true });
			return json({ records: all.slice(2), next_cursor: null, untrusted: true });
		}
		if (path === "/api/v1/backups/blobs" && method === "GET") {
			const list = [...blobs].filter(([key]) => key.startsWith(body.prefix));
			return json({ blobs: list.map(([key, b]) => ({ key, size: b.bytes.length, etag: b.etag })), next_cursor: null });
		}
		if (path === "/api/v1/backups/blobs/content") {
			const blob = blobs.get(body.key);
			if (!blob || vanished.has(body.key)) return json({ code: "not_found" }, 404);
			if (body.etag !== undefined && body.etag !== blob.etag) return json({ code: "conflict" }, 409);
			const offset = Number(body.offset ?? 0);
			const part = blob.bytes.subarray(offset, offset + 8 * 1024 * 1024);
			const next = changeAfterFirstPart.get(body.key);
			if (next && offset === 0) {
				changeAfterFirstPart.delete(body.key);
				blobs.set(body.key, next);
			}
			return json({
				key: body.key,
				size: blob.bytes.length,
				etag: blob.etag,
				offset,
				content_base64: part.toString("base64"),
			});
		}
		if (path === "/api/v1/backups/blobs" && method === "POST") {
			const bytes = Buffer.from(body.content_base64, "base64");
			uploads.push({
				key: body.key,
				bytes: bytes.length,
				part: body.part_number,
				complete: body.complete !== undefined,
				driveId: body.drive_id,
			});
			const sent = [...(parts.get(body.key) ?? []), bytes];
			parts.set(body.key, sent);
			if (body.part_number === undefined || body.complete !== undefined) {
				parts.delete(body.key);
				const lost = lostComplete.get(body.key);
				lostComplete.delete(body.key);
				blobs.set(body.key, { bytes: lost ?? Buffer.concat(sent), etag: "new" });
				// The instance completed the upload, but the answer got lost: the retry finds no upload.
				if (lost !== undefined) return json({ code: "conflict", detail: "No upload has that id." }, 409);
			}
			return json({
				key: body.key,
				size: bytes.length,
				upload_id: body.part_number ? "up1" : null,
				etag: `p${body.part_number}`,
			});
		}
		const undeleteMatch = /^\/api\/v1\/backups\/principals\/([^/]+)\/undelete$/.exec(path);
		if (undeleteMatch && method === "POST") {
			const id = decodeURIComponent(undeleteMatch[1] as string);
			// As the instance: an address of a different live mailbox gives a conflict, and nothing changes.
			const sent = [body.primary_address, ...(body.aliases ?? [])] as string[];
			const unsaved = sent.find((address) => !mailDomains.has(address.split("@")[1] ?? ""));
			if (unsaved)
				return json({ code: "invalid", detail: `The address ${unsaved} does not use a saved mail domain.` }, 400);
			const holder = [...extraOwners.values()].find(
				(owner) => owner.id !== id && !owner.deleted && owner.addresses.some((address) => sent.includes(address)),
			);
			if (holder) return json({ code: "conflict", detail: `${holder.name} has the address.` }, 409);
			const extra = extraOwners.get(id);
			let undeleted: boolean;
			if (extra) {
				undeleted = extra.deleted;
				extra.deleted = false;
			} else undeleted = deleted.delete(id);
			if (undeleted) undeletes.push({ principal_id: id, primary_address: body.primary_address, aliases: body.aliases });
			return json({ principal_id: id, undeleted });
		}
		if (path === "/api/v1/backups/restores") {
			if (vanished.has(`restore:${body.kind}:${body.id}`)) return json({ code: "not_found" }, 404);
			restores.push({ kind: body.kind, id: body.id, seqs: [], committed: false, driveId: body.drive_id });
			// A live object that deletes a blob after the first check of the CLI, and before the start of its restore.
			for (const key of deleteAtBegin) blobs.delete(key);
			deleteAtBegin.clear();
			return json({ restore_id: `rst_${restores.length}` });
		}
		const rowsMatch = /^\/api\/v1\/backups\/restores\/rst_(\d+)\/(rows|commit)$/.exec(path);
		if (rowsMatch) {
			const restore = restores[Number(rowsMatch[1]) - 1];
			if (!restore) return json({ code: "not_found" }, 404);
			if (rowsMatch[2] === "rows") restore.seqs.push(body.seq);
			else restore.committed = true;
			return json(
				rowsMatch[2] === "rows"
					? { accepted_seq: body.seq }
					: { tables: {}, orphan_rows: 0, schema_version: 3, already_committed: false },
			);
		}
		return json({ code: "not_found", detail: path }, 404);
	};
	const uploads: { key: string; bytes: number; part?: number; complete: boolean; driveId?: unknown }[] = [];
	const parts = new Map<string, Buffer[]>();
	// Uploads whose complete call gets a conflict, and the bytes that the instance then has under the key.
	const lostComplete = new Map<string, Buffer>();
	return {
		deleteAtBegin,
		fetch,
		calls,
		failures,
		vanished,
		changing,
		changeAfterFirstPart,
		blobs,
		restores,
		uploads,
		lostComplete,
		deleted,
		undeletes,
		extraOwners,
		deletedShared,
		release,
	};
}

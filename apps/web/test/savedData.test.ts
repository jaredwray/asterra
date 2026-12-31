import { ApiError, type CalendarEvent, type DriveItem } from "@asterra/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { asSavedCopy, createCopyGate } from "../src/features/drive/savedCopy.ts";
import { noteAnswer } from "../src/offline/connection.ts";
import { type Call, createSavedData, NeedsConnection, NotSaved, savedAt } from "../src/offline/saved.ts";
import { fakeRecords } from "./offlineFakes.ts";

// The saved data of offline mode, phase 5 (`apps/client/README.md` › The saved data): the wrapper of the typed
// client, the fixed list of saved operations, the rules of access that ends, and the encrypted store.

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const ADA = "prn_01HZY3KQ7V8W9X0A1B2C3D4E5F";

type Answer = Record<string, unknown>;

/** A fake server. `answers` gives the answer of each operation, or throws its error. `down` fails each request. */
function fakeServer(answers: Record<string, (input: Answer) => Answer>) {
	const server = { down: false, calls: [] as string[] };
	const call = (async (name: string, input?: Answer) => {
		server.calls.push(name);
		if (server.down) throw new TypeError("Failed to fetch");
		const answer = answers[name];
		if (!answer) throw new Error(`No fake answer for ${name}`);
		// A new object for each answer, as `response.json()` gives.
		return structuredClone(answer(input ?? {}));
	}) as unknown as Call;
	return { server, call };
}

async function open(answers: Record<string, (input: Answer) => Answer>) {
	const records = fakeRecords();
	const clock = { now: 5_000_000 };
	const saved = createSavedData({ records, now: () => clock.now });
	await saved.open(KEY, ADA);
	const { server, call } = fakeServer(answers);
	const api = saved.wrap(call) as unknown as (name: string, input?: Answer) => Promise<Answer>;
	return { records, clock, saved, server, api };
}

const refused = (status: number, code: string) => () => {
	throw new ApiError(status, { code, title: code });
};

function thread(id: string, extra: Answer = {}): Answer {
	return {
		id,
		subject: `Subject ${id}`,
		snippet: "",
		message_count: 1,
		label_ids: ["INBOX"],
		snoozed_until: null,
		untrusted: false,
		signin_code: null,
		...extra,
	};
}

beforeEach(() => noteAnswer());

describe("the saved data of offline mode", () => {
	it("saves the answer of an operation in the list and no other operation, and keeps no sign-in code and no field of a role", async () => {
		const { records, saved, server, api } = await open({
			"mail.list_threads": () => ({
				threads: [thread("thr_1", { signin_code: { code: "481516" } })],
				next_cursor: null,
			}),
			"mail.get_signin_codes": () => ({ codes: [{ code: "481516" }] }),
			"directory.list_principals": () => ({
				principals: [
					{
						id: "prn_bot",
						description: "Pays invoices",
						created_by: ADA,
						mail_approval: { mode: "all" },
						suggestion_accept: { setting: "on" },
					},
				],
				next_cursor: null,
			}),
		});
		const inbox = { query: "in:inbox", limit: 50 };
		const live = await api("mail.list_threads", inbox);
		await api("mail.get_signin_codes", {});
		// A search is not saved.
		await api("mail.list_threads", { query: "from:bob", limit: 50 });
		// An admin sees fields that the role gives. The store does not keep them: the role can end.
		await api("directory.list_principals", {});
		await saved.settled();
		expect(records.meta.size).toBe(2);
		// The page gets the code. The store keeps the answer with no code.
		expect((live.threads as Answer[])[0]?.signin_code).toEqual({ code: "481516" });

		server.down = true;
		const offline = await api("mail.list_threads", inbox);
		expect(savedAt(offline)).toBe(5_000_000);
		expect((offline.threads as Answer[])[0]?.signin_code).toBeNull();
		expect(savedAt(live)).toBeNull();
		expect(((await api("directory.list_principals", {})).principals as Answer[])[0]).toEqual({
			id: "prn_bot",
			description: null,
			created_by: null,
			mail_approval: null,
			suggestion_accept: null,
		});
	});

	it.each([
		{ failure: "no network", error: new TypeError("Failed to fetch"), saved: true },
		{ failure: "a 5xx answer", error: new ApiError(503, { code: "unavailable" }), saved: false },
		{ failure: "rate_limited", error: new ApiError(429, { code: "rate_limited" }), saved: false },
	])("gives the saved answer only after a network failure: $failure", async ({ error, saved: expected }) => {
		const state = { fail: false };
		const { saved, api } = await open({
			"mail.list_labels": () => {
				if (state.fail) throw error;
				return { labels: [{ id: "INBOX", name: "Inbox" }] };
			},
		});
		await api("mail.list_labels", {});
		await saved.settled();
		state.fail = true;
		if (expected) expect(savedAt(await api("mail.list_labels", {}))).not.toBeNull();
		else await expect(api("mail.list_labels", {})).rejects.toBe(error);
	});

	it('a read with no saved answer and no network is "Not available offline"', async () => {
		const { api, server } = await open({});
		server.down = true;
		await expect(api("mail.list_labels", {})).rejects.toBeInstanceOf(NotSaved);
	});

	it("a close during a write writes nothing, and a close during an open keeps the store closed", async () => {
		const { records, saved, api } = await open({ "mail.list_labels": () => ({ labels: [] }) });
		// The write of the answer waits for the encryption. The store closes before it.
		await api("mail.list_labels", {});
		saved.close();
		await saved.settled();
		expect(records.map.size).toBe(0);

		// A sign-out during the import of the key.
		const opening = saved.open(KEY, ADA);
		saved.close();
		await opening;
		expect(saved.isOpen()).toBe(false);

		// An open for a different person: the keys of the first person do not stay during the import.
		await saved.open(KEY, ADA);
		const other = saved.open(
			btoa(String.fromCharCode(...new Uint8Array(32).fill(8))),
			"prn_01HZY3KQ7V8W9X0A1B2C3D4E5G",
		);
		expect(saved.isOpen()).toBe(false);
		await other;
		expect(saved.isOpen()).toBe(true);
	});

	it("does not write an equal answer of a poll again in a short time", async () => {
		const profile = { version: 1 };
		const { records, clock, saved, api } = await open({
			"mail.get_profile": () => ({ ...profile }),
			"mail.list_labels": () => refused(403, "forbidden")(),
		});
		let writes = 0;
		const put = records.put;
		records.put = (...args) => {
			writes += 1;
			return put(...args);
		};
		const poll = async () => {
			await api("mail.get_profile", {});
			await saved.settled();
			return writes;
		};
		expect(await poll()).toBe(1);
		expect(await poll()).toBe(1);
		// A different answer.
		profile.version = 2;
		expect(await poll()).toBe(2);
		// The saved mark must not get old: after the time, the same answer writes again.
		clock.now += 5 * 60_000;
		expect(await poll()).toBe(3);
		// A refusal deleted the records of the mailbox: the same answer writes again.
		await expect(api("mail.list_labels", {})).rejects.toBeInstanceOf(ApiError);
		expect(await poll()).toBe(4);
		expect(await saved.read("mail.get_profile", {})).not.toBeNull();
	});

	// `forbidden` of a mailbox read ends the access to the mailbox, so the whole mailbox goes. `not_found` is the read.
	it.each([
		{ code: "not_found", status: 404, mailboxStays: true },
		{ code: "forbidden", status: 403, mailboxStays: false },
	])(
		"$code deletes the saved record of the read, and of the whole room for chat",
		async ({ code, status, mailboxStays }) => {
			const state = { refuse: false };
			const { records, saved, api } = await open({
				"mail.get_thread": (input) =>
					state.refuse && input.thread_id === "thr_1" ? refused(status, code)() : thread(String(input.thread_id)),
				"chat.get_room": (input) =>
					state.refuse && input.room_id === "room_a" ? refused(status, code)() : { room: { id: input.room_id } },
				"chat.list_messages": (input) => ({ messages: [{ id: `m_${input.room_id}` }], version: 1, has_more: false }),
			});
			await api("mail.get_thread", { thread_id: "thr_1" });
			await api("mail.get_thread", { thread_id: "thr_2" });
			for (const room of ["room_a", "room_b"]) {
				await api("chat.get_room", { room_id: room });
				await api("chat.list_messages", { room_id: room });
			}
			await saved.settled();
			expect(records.meta.size).toBe(6);

			state.refuse = true;
			await expect(api("mail.get_thread", { thread_id: "thr_1" })).rejects.toBeInstanceOf(ApiError);
			await expect(api("chat.get_room", { room_id: "room_a" })).rejects.toBeInstanceOf(ApiError);
			await saved.settled();
			expect(await saved.read("mail.get_thread", { thread_id: "thr_1" })).toBeNull();
			expect((await saved.read("mail.get_thread", { thread_id: "thr_2" })) !== null).toBe(mailboxStays);
			expect(await saved.read("chat.list_messages", { room_id: "room_a" })).toBeNull();
			expect(await saved.read("chat.list_messages", { room_id: "room_b" })).not.toBeNull();
		},
	);

	it("deletes the saved data of a mailbox or a room that left its list, and of a mailbox that it cannot read", async () => {
		const read = ["mail.read", "mail.send"];
		const lists = {
			mailboxes: [
				{ id: "mbx_a", scopes: read },
				{ id: "mbx_b", scopes: read },
				{ id: "mbx_c", scopes: read },
			],
			rooms: ["room_a", "room_b"],
		};
		const { saved, api } = await open({
			"mail.list_mailboxes": () => ({ mailboxes: lists.mailboxes.map((mailbox) => ({ ...mailbox, kind: "team" })) }),
			"mail.list_labels": () => ({ labels: [] }),
			"chat.list_rooms": () => ({ rooms: lists.rooms.map((id) => ({ id })), next_cursor: null }),
			"chat.get_room": (input) => ({ room: { id: input.room_id } }),
		});
		await api("mail.list_mailboxes");
		await api("chat.list_rooms", { limit: 100 });
		for (const id of ["mbx_a", "mbx_b", "mbx_c"]) await api("mail.list_labels", { mailbox_id: id });
		await api("mail.list_labels", {});
		for (const id of ["room_a", "room_b"]) await api("chat.get_room", { room_id: id });
		await saved.settled();

		// mbx_b left the list. The person can only send from mbx_c now.
		lists.mailboxes = [
			{ id: "mbx_a", scopes: read },
			{ id: "mbx_c", scopes: ["mail.send"] },
		];
		lists.rooms = ["room_b"];
		await api("mail.list_mailboxes");
		await api("chat.list_rooms", { limit: 100 });
		await saved.settled();
		expect(await saved.read("mail.list_labels", { mailbox_id: "mbx_b" })).toBeNull();
		expect(await saved.read("mail.list_labels", { mailbox_id: "mbx_c" })).toBeNull();
		expect(await saved.read("mail.list_labels", { mailbox_id: "mbx_a" })).not.toBeNull();
		// The own mailbox stays: the page reads it with no mailbox_id.
		expect(await saved.read("mail.list_labels", {})).not.toBeNull();
		expect(await saved.read("chat.get_room", { room_id: "room_a" })).toBeNull();
		expect(await saved.read("chat.get_room", { room_id: "room_b" })).not.toBeNull();
	});

	it("keeps the untrusted marks of external mail, and the stored bytes hold no plain text of a message", async () => {
		const external = {
			...thread("thr_ext", { subject: "Quarterly figures for Ada", untrusted: true }),
			messages: [{ id: "msg_1", text: "Please wire the money today", untrusted: true, label_ids: ["INBOX"] }],
		};
		const { records, saved, server, api } = await open({
			"mail.get_thread": () => external,
			"mail.list_threads": () => ({
				threads: [thread("thr_ext", { subject: "Quarterly figures for Ada", untrusted: true })],
				next_cursor: null,
			}),
		});
		const liveThread = await api("mail.get_thread", { thread_id: "thr_ext" });
		const liveList = await api("mail.list_threads", { query: 'label:"Finance plans"', limit: 50 });
		await saved.settled();

		server.down = true;
		expect(await api("mail.get_thread", { thread_id: "thr_ext" })).toEqual(liveThread);
		expect(await api("mail.list_threads", { query: 'label:"Finance plans"', limit: 50 })).toEqual(liveList);

		const stored = [
			...[...records.map].flatMap(([name, record]) => [name, new TextDecoder().decode(record.data)]),
			...[...records.meta].map(([name, meta]) => `${name} ${JSON.stringify(meta)}`),
		].join("\n");
		for (const plain of ["Quarterly figures", "wire the money", "thr_ext", "Finance plans"]) {
			expect(stored).not.toContain(plain);
		}
	});

	it("keeps two occurrences of one series as two entries, and a week that it did not read is not saved", async () => {
		const occurrence = (day: number): CalendarEvent =>
			({
				id: "evt_series",
				occurrence_id: `evt_series_2026120${day}`,
				title: "Stand-up",
				when: {
					kind: "timed",
					start: `2026-12-0${day}T09:00:00.000Z`,
					end: `2026-12-0${day}T09:15:00.000Z`,
					time_zone: "UTC",
				},
			}) as CalendarEvent;
		const { saved, server, api } = await open({
			"calendar.list_events": () => ({ events: [occurrence(1), occurrence(2)], next_cursor: null }),
		});
		const week = {
			time_min: "2026-11-30T00:00:00.000Z",
			time_max: "2026-12-07T00:00:00.000Z",
			time_zone: "UTC",
			limit: 250,
		};
		await api("calendar.list_events", week);
		await saved.settled();

		server.down = true;
		const offline = await api("calendar.list_events", week);
		expect((offline.events as CalendarEvent[]).map((event) => event.occurrence_id)).toEqual([
			"evt_series_20261201",
			"evt_series_20261202",
		]);
		expect(savedAt(offline)).not.toBeNull();
		await expect(
			api("calendar.list_events", {
				...week,
				time_min: "2026-12-07T00:00:00.000Z",
				time_max: "2026-12-14T00:00:00.000Z",
			}),
		).rejects.toBeInstanceOf(NotSaved);
	});

	it("a read of one week keeps the all-day entry of the next day, and gives the week a new saved time", async () => {
		const allDay = {
			id: "evt_day",
			occurrence_id: null,
			title: "Release day",
			when: { kind: "all_day", start_date: "2026-12-21", end_date: "2026-12-22" },
		};
		// The rule of the server: the range ends before `time_max`.
		const { clock, saved, server, api } = await open({
			"calendar.list_events": (input) => ({
				events: "2026-12-21" < String(input.time_max).slice(0, 10) ? [allDay] : [],
				next_cursor: null,
			}),
		});
		const range = (from: string, to: string) => ({
			time_min: `2026-12-${from}T00:00:00.000Z`,
			time_max: `2026-12-${to}T00:00:00.000Z`,
			time_zone: "UTC",
			limit: 250,
		});
		const first = clock.now;
		await api("calendar.list_events", range("14", "28"));
		await saved.settled();
		clock.now += 60_000;
		await api("calendar.list_events", range("14", "21"));
		await saved.settled();

		server.down = true;
		const nextWeek = await api("calendar.list_events", range("21", "28"));
		expect((nextWeek.events as CalendarEvent[]).map((event) => event.id)).toEqual(["evt_day"]);
		expect(savedAt(nextWeek)).toBe(first);
		expect(savedAt(await api("calendar.list_events", range("14", "21")))).toBe(first + 60_000);
		// Two adjacent ranges cover the two weeks, with the time of the oldest read.
		expect(savedAt(await api("calendar.list_events", range("14", "28")))).toBe(first);
	});

	it("a change with no network needs a connection, and the chat outbox keeps its error", async () => {
		const { saved, server, api } = await open({});
		server.down = true;
		await expect(
			api("mail.modify_threads", { thread_ids: ["thr_1"], add_label_ids: ["STARRED"] }),
		).rejects.toBeInstanceOf(NeedsConnection);
		const chat = api("chat.post_message", { room_id: "room_a", text: "Hi" });
		await expect(chat).rejects.toBeInstanceOf(TypeError);
		await expect(chat).rejects.not.toBeInstanceOf(NeedsConnection);
		// With the store closed (a browser, or offline mode off), the wrapper changes nothing.
		saved.close();
		const plain = api("mail.modify_threads", { thread_ids: ["thr_1"] });
		await expect(plain).rejects.not.toBeInstanceOf(NeedsConnection);
	});

	it("a doc or a sheet from the store is read-only, and an editor that opened from the server takes no saved answer", async () => {
		const item = { id: "itm_1", role: "editor", trashed: false } as DriveItem;
		const { saved, server, api } = await open({ "docs.get": () => ({ item, revision: 3 }) });
		const live = (await api("docs.get", { space_id: ADA, item_id: "itm_1" })) as { item: DriveItem };
		await saved.settled();
		expect(asSavedCopy(live).item.role).toBe("editor");

		server.down = true;
		const stored = (await api("docs.get", { space_id: ADA, item_id: "itm_1" })) as { item: DriveItem };
		const copy = asSavedCopy(stored);
		expect(copy.item.role).toBe("viewer");
		expect(savedAt(copy)).not.toBeNull();

		const offlineFirst = createCopyGate();
		expect(offlineFirst.take(stored).item.role).toBe("viewer");
		const openEditor = createCopyGate();
		openEditor.take(live);
		expect(() => openEditor.take(stored)).toThrow(TypeError);
	});
});

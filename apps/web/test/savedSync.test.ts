import { ApiError, addDays, CALENDAR_LIMITS, CHAT_LIMITS, type ChatMessage, zonedDate } from "@asterra/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { periodOf } from "../src/features/calendar/model.ts";
import { MAIL_PAGE_SIZE } from "../src/features/mail/data.ts";
import { noteAnswer } from "../src/offline/connection.ts";
import { createDataSync, mergeRoomChanges } from "../src/offline/dataSync.ts";
import { OFFLINE_LIMITS } from "../src/offline/limits.ts";
import { type Call, createSavedData, savedAt } from "../src/offline/saved.ts";
import { fakeRecords } from "./offlineFakes.ts";

// The read-ahead of offline mode, phase 5 (`apps/client/README.md` › The saved data › Sync): mail by the version of
// the mailbox, chat by `changed_after`, calendar by `calendar.list_changes`, and the limits.

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
const ADA = "prn_01HZY3KQ7V8W9X0A1B2C3D4E5F";
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-17T12:00:00.000Z");

type Answer = Record<string, unknown>;

interface World {
	/** True while the server does not answer. */
	down: boolean;
	version: number;
	/** The inbox threads, newest first: id and age in days. */
	inbox: { id: string; days: number }[];
	mailboxes: { id: string; kind: string; scopes: string[] }[];
	/** Each operation, or mailbox id, that the server refuses with `forbidden`. */
	forbidden: Set<string>;
	/** The rooms of the person, newest first, and the size of a page of them. */
	rooms: { id: string; version: number }[];
	roomPage: number;
	/** The messages of each room, by `seq`. */
	messages: Record<string, ChatMessage[]>;
	changes: { cursor: string; changes: unknown[] };
	events: unknown[];
}

const ALL_MAIL = ["mail.read", "mail.modify", "mail.send"];
/** The size of a page of chat messages of the fake server. */
const CHAT_PAGE = 2;

const message = (seq: number, extra: Partial<ChatMessage> = {}) =>
	({
		id: `m${seq}`,
		seq,
		text: `Text ${seq}`,
		deleted: false,
		parent_id: null,
		also_in_room: false,
		thread: null,
		version: seq,
		...extra,
	}) as ChatMessage;

const thread = (count: number) => ({ reply_count: count, last_reply_at: new Date(NOW).toISOString(), authors: [] });

async function setup(limits: Partial<Record<keyof typeof OFFLINE_LIMITS, number>> = {}, zone = "UTC") {
	const clock = { now: NOW };
	const world: World = {
		down: false,
		version: 1,
		inbox: [],
		mailboxes: [{ id: ADA, kind: "personal", scopes: ALL_MAIL }],
		forbidden: new Set(),
		rooms: [],
		roomPage: 100,
		messages: {},
		changes: { cursor: "c1", changes: [] },
		events: [],
	};
	const calls: { name: string; input: Answer }[] = [];
	const summary = (entry: { id: string; days: number }) => ({
		id: entry.id,
		message_count: 1,
		label_ids: ["INBOX"],
		snoozed_until: null,
		last_message_at: new Date(NOW - entry.days * DAY).toISOString(),
		signin_code: null,
	});
	const answers: Record<string, (input: Answer) => Answer> = {
		"mail.list_mailboxes": () => ({ mailboxes: world.mailboxes }),
		"mail.get_profile": (input) => {
			if (world.forbidden.has(String(input.mailbox_id))) throw new ApiError(403, { code: "forbidden" });
			return { version: world.version };
		},
		"mail.list_labels": () => ({ labels: [] }),
		"mail.get_inbox_splits": () => ({ splits: [] }),
		"mail.list_threads": (input) => {
			const start = input.cursor === undefined ? 0 : Number(input.cursor);
			const size = 2;
			const page = world.inbox.slice(start, start + size).map(summary);
			return { threads: page, next_cursor: start + size < world.inbox.length ? String(start + size) : null };
		},
		"mail.get_thread": (input) => ({
			id: input.thread_id,
			label_ids: ["INBOX"],
			snoozed_until: null,
			messages: [{ id: `msg_${input.thread_id}` }],
		}),
		"chat.list_rooms": (input) => {
			const start = input.cursor === undefined ? 0 : Number(input.cursor);
			const end = start + world.roomPage;
			return { rooms: world.rooms.slice(start, end), next_cursor: end < world.rooms.length ? String(end) : null };
		},
		"chat.get_room": (input) => ({ room: { id: input.room_id } }),
		"chat.list_replies": () => ({ messages: [], version: 1, has_more: false }),
		"chat.list_messages": (input) => {
			const every = world.messages[String(input.room_id)] ?? [];
			const version = Math.max(0, ...every.map((item) => item.version));
			// As the server: a reply that is only in its thread is in no list of the room, also not in a change.
			const all = every.filter((item) => item.parent_id === null || item.also_in_room);
			if (input.changed_after !== undefined) {
				const changed = all
					.filter((item) => item.version > Number(input.changed_after))
					.sort((a, b) => a.version - b.version);
				return { messages: changed.slice(0, CHAT_PAGE), version, has_more: changed.length > CHAT_PAGE };
			}
			const older = all.filter((item) => input.before === undefined || item.seq < Number(input.before));
			const size = input.limit === undefined ? CHAT_PAGE : Number(input.limit);
			return { messages: older.slice(-size), version, has_more: older.length > size };
		},
		"calendar.list_changes": (input) =>
			input.cursor === undefined
				? { cursor: world.changes.cursor, changes: [], has_more: false, expired: false }
				: { ...world.changes, has_more: false, expired: false },
		"calendar.list_events": () => ({ events: world.events, next_cursor: null }),
		"calendar.list_shared_calendars": () => ({ calendars: [], next_cursor: null }),
	};
	const fake = (async (name: string, input?: Answer) => {
		calls.push({ name, input: input ?? {} });
		if (world.down) throw new TypeError("Failed to fetch");
		if (world.forbidden.has(name)) throw new ApiError(403, { code: "forbidden" });
		const answer = answers[name];
		if (!answer) throw new Error(`No fake answer for ${name}`);
		return structuredClone(answer(input ?? {}));
	}) as unknown as Call;
	const records = fakeRecords();
	const saved = createSavedData({ records, now: () => clock.now });
	await saved.open(KEY, ADA);
	const call = saved.wrap(fake);
	/** A read of a page, through the same wrapper. */
	const api = call as unknown as (name: string, input?: Answer) => Promise<Answer>;
	const sync = createDataSync({
		call,
		saved,
		now: () => clock.now,
		zone: () => zone,
		limits: { ...OFFLINE_LIMITS, ...limits },
	});
	const count = (name: string, where: (input: Answer) => boolean = () => true) =>
		calls.filter((item) => item.name === name && where(item.input)).length;
	return { clock, world, calls, count, records, saved, sync, api };
}

beforeEach(() => noteAnswer());

describe("the read-ahead of offline mode", () => {
	it("reads a mailbox again only after a new version, and at most one time in the interval", async () => {
		const { clock, world, count, sync } = await setup();
		world.inbox = [{ id: "thr_a", days: 1 }];
		await sync.run();
		expect(count("mail.list_threads")).toBe(1);
		expect(count("mail.get_thread")).toBe(1);

		// In the interval: no read of the mailbox, also after a change.
		world.version = 2;
		clock.now += 60_000;
		await sync.run();
		expect(count("mail.get_profile")).toBe(1);

		// After the interval, with the same version: the profile only.
		world.version = 1;
		clock.now += OFFLINE_LIMITS.syncIntervalMs;
		await sync.run();
		expect(count("mail.get_profile")).toBe(2);
		expect(count("mail.list_threads")).toBe(1);

		// A new version: the inbox again. A thread with the same fingerprint is not read again.
		world.version = 3;
		clock.now += OFFLINE_LIMITS.syncIntervalMs;
		await sync.run();
		expect(count("mail.list_threads")).toBe(2);
		expect(count("mail.get_thread")).toBe(1);
	});

	it("stops the inbox at the limit of threads and at the limit of days", async () => {
		const byCount = await setup({ mailThreadsPerMailbox: 3 });
		byCount.world.inbox = ["a", "b", "c", "d", "e"].map((id) => ({ id: `thr_${id}`, days: 1 }));
		await byCount.sync.run();
		expect(byCount.count("mail.get_thread")).toBe(3);

		const byAge = await setup();
		byAge.world.inbox = [
			{ id: "thr_new", days: 2 },
			{ id: "thr_mid", days: 29 },
			{ id: "thr_old", days: 31 },
			{ id: "thr_older", days: 40 },
		];
		await byAge.sync.run();
		expect(byAge.calls.filter((item) => item.name === "mail.get_thread").map((item) => item.input.thread_id)).toEqual([
			"thr_new",
			"thr_mid",
		]);
	});

	it("reads at most the limit of threads in one run, and the next run reads the rest", async () => {
		const { clock, world, count, sync } = await setup({ mailThreadReadsPerRun: 2 });
		world.inbox = ["a", "b", "c"].map((id) => ({ id: `thr_${id}`, days: 1 }));
		await sync.run();
		expect(count("mail.get_thread")).toBe(2);
		// The version did not change, but the mailbox is not complete.
		clock.now += OFFLINE_LIMITS.syncIntervalMs;
		await sync.run();
		expect(count("mail.get_thread", (input) => input.thread_id === "thr_c")).toBe(1);
		expect(count("mail.get_thread")).toBe(3);
		// Complete: the profile only.
		clock.now += OFFLINE_LIMITS.syncIntervalMs;
		await sync.run();
		expect(count("mail.list_threads")).toBe(4);
	});

	it("reads the threads again after the limits removed them, also with no new version", async () => {
		const { clock, world, count, sync, api, saved } = await setup();
		// The last messages are new at the time of the second run, so the limit of days keeps them.
		world.inbox = ["a", "b"].map((id) => ({ id: `thr_${id}`, days: -30 }));
		await sync.run();
		expect(count("mail.get_thread")).toBe(2);
		// The page reads the inbox later, so its list is newer than its threads. The threads then pass the age limit.
		clock.now += 29 * DAY;
		await api("mail.list_threads", { query: "in:inbox", limit: MAIL_PAGE_SIZE });
		await saved.settled();
		clock.now += 2 * DAY;
		await sync.run();
		expect(count("mail.get_thread")).toBe(4);
		expect(await saved.read("mail.get_thread", { thread_id: "thr_a" })).not.toBeNull();
	});

	it.each([
		{ refusal: "of one mailbox", forbidden: "tmb_gone", otherMailboxes: 1 },
		{ refusal: "of the list of mailboxes", forbidden: "mail.list_mailboxes", otherMailboxes: 0 },
	])(
		"skips a mailbox with no mail.read, and a refusal $refusal does not stop the other reads",
		async ({ forbidden, otherMailboxes }) => {
			const { world, count, sync } = await setup();
			world.mailboxes.push(
				{ id: "tmb_send", kind: "team", scopes: ["mail.send"] },
				{ id: "tmb_gone", kind: "team", scopes: ALL_MAIL },
				{ id: "tmb_ok", kind: "delegated", scopes: ["mail.read"] },
			);
			world.forbidden.add(forbidden);
			world.rooms = [{ id: "room_a", version: 1 }];
			await sync.run();
			expect(count("mail.get_profile", (input) => input.mailbox_id === "tmb_send")).toBe(0);
			expect(count("mail.get_profile", (input) => input.mailbox_id === "tmb_ok")).toBe(otherMailboxes);
			expect(count("chat.list_messages")).toBe(1);
			expect(count("calendar.list_events")).toBe(1);
		},
	);

	it("a run with no answer of the server uses no saved answer", async () => {
		const { clock, world, count, sync, api } = await setup();
		world.inbox = [{ id: "thr_a", days: 1 }];
		await sync.run();
		// New mail. The poll of a page saves the new profile, then the server does not answer.
		world.inbox.unshift({ id: "thr_b", days: 0 });
		world.version = 2;
		clock.now += OFFLINE_LIMITS.syncIntervalMs;
		await api("mail.get_profile", {});
		world.down = true;
		await sync.run();
		// The saved profile has the new version, but the run did not read the inbox: the version is not recorded.
		world.down = false;
		noteAnswer();
		clock.now += OFFLINE_LIMITS.syncIntervalMs;
		await sync.run();
		expect(count("mail.get_thread", (input) => input.thread_id === "thr_b")).toBe(1);
	});

	it("reads a new room with one older page, then only its changes", async () => {
		const { world, count, saved, sync, api } = await setup();
		world.rooms = [{ id: "room_a", version: 5 }];
		world.messages.room_a = [1, 2, 3, 4, 5].map((seq) => message(seq));
		await sync.run();
		const page = async () =>
			(await saved.read("chat.list_messages", { room_id: "room_a" }))?.answer as {
				messages: ChatMessage[];
				version: number;
				has_more: boolean;
			};
		expect((await page()).messages.map((item) => item.seq)).toEqual([1, 2, 3, 4, 5]);
		expect((await page()).has_more).toBe(false);

		// The person opened a thread: its replies are saved.
		await api("chat.list_replies", { room_id: "room_a", message_id: "m1" });
		await saved.settled();
		expect(await saved.read("chat.list_replies", { room_id: "room_a", message_id: "m1" })).not.toBeNull();
		// No new version of the room: no read.
		await sync.run();
		expect(count("chat.list_messages", (input) => input.changed_after !== undefined)).toBe(0);

		// Three changes, in two pages of `changed_after`: a deleted message, a new message, and the first message of
		// the thread, after a new reply. The reply itself is not in the feed.
		world.messages.room_a = [
			message(1, { thread: thread(1), version: 8 }),
			message(2, { deleted: true, text: "", version: 6 }),
			message(3),
			message(4),
			message(5),
			message(6, { version: 7 }),
			message(7, { parent_id: "m1", version: 8 }),
		];
		world.rooms = [{ id: "room_a", version: 8 }];
		await sync.run();
		expect((await page()).messages.map((item) => [item.seq, item.text])).toEqual([
			[1, "Text 1"],
			[2, ""],
			[3, "Text 3"],
			[4, "Text 4"],
			[5, "Text 5"],
			[6, "Text 6"],
		]);
		expect((await page()).version).toBe(8);
		expect(count("chat.list_messages", (input) => input.changed_after === 5)).toBe(1);
		expect(count("chat.list_messages", (input) => input.changed_after === 7)).toBe(1);
		// The saved replies of the room are not correct now.
		expect(await saved.read("chat.list_replies", { room_id: "room_a", message_id: "m1" })).toBeNull();

		// A second reply: only the first message of the thread is in the feed, with a new count.
		await api("chat.list_replies", { room_id: "room_a", message_id: "m1" });
		await saved.settled();
		world.messages.room_a[0] = message(1, { thread: thread(2), version: 10 });
		world.messages.room_a.push(message(8, { parent_id: "m1", version: 10 }));
		world.rooms = [{ id: "room_a", version: 10 }];
		await sync.run();
		expect(await saved.read("chat.list_replies", { room_id: "room_a", message_id: "m1" })).toBeNull();

		// The replies go: the first message has no thread now, but it had one.
		await api("chat.list_replies", { room_id: "room_a", message_id: "m1" });
		await saved.settled();
		world.messages.room_a[0] = message(1, { version: 11 });
		world.messages.room_a = world.messages.room_a.filter((item) => item.parent_id === null);
		world.rooms = [{ id: "room_a", version: 11 }];
		await sync.run();
		expect(await saved.read("chat.list_replies", { room_id: "room_a", message_id: "m1" })).toBeNull();

		// A change of a message deletes only the saved replies of that message.
		await api("chat.list_replies", { room_id: "room_a", message_id: "m1" });
		await api("chat.list_replies", { room_id: "room_a", message_id: "m3" });
		await saved.settled();
		world.messages.room_a[2] = message(3, { text: "Edited", version: 12 });
		world.rooms = [{ id: "room_a", version: 12 }];
		await sync.run();
		expect(await saved.read("chat.list_replies", { room_id: "room_a", message_id: "m1" })).not.toBeNull();
		expect(await saved.read("chat.list_replies", { room_id: "room_a", message_id: "m3" })).toBeNull();

		// The open page saves the room before the read-ahead: its new answer deletes the replies that it makes wrong.
		await api("chat.list_replies", { room_id: "room_a", message_id: "m6" });
		await saved.settled();
		world.messages.room_a[5] = message(6, { text: "Edited", version: 13 });
		world.rooms = [{ id: "room_a", version: 13 }];
		await api("chat.list_messages", { room_id: "room_a" });
		await saved.settled();
		await sync.run();
		expect(await saved.read("chat.list_replies", { room_id: "room_a", message_id: "m1" })).not.toBeNull();
		expect(await saved.read("chat.list_replies", { room_id: "room_a", message_id: "m6" })).toBeNull();
	});

	it("deletes the saved data of a room that left a list of more than one page", async () => {
		const { world, saved, sync } = await setup();
		world.roomPage = 2;
		world.rooms = ["a", "b", "c", "d"].map((id) => ({ id: `room_${id}`, version: 1 }));
		await sync.run();
		expect(await saved.read("chat.get_room", { room_id: "room_b" })).not.toBeNull();
		world.rooms = ["a", "c", "d"].map((id) => ({ id: `room_${id}`, version: 1 }));
		await sync.run();
		expect(await saved.read("chat.get_room", { room_id: "room_b" })).toBeNull();
		// A room of the second page stays.
		expect(await saved.read("chat.get_room", { room_id: "room_d" })).not.toBeNull();
		// With more than one page, the room list of the page also reads the starred view.
		expect(await saved.read("chat.list_rooms", { view: "starred", limit: CHAT_LIMITS.pageSize })).not.toBeNull();
	});

	it("deletes a saved thread that no saved thread list names", async () => {
		const { clock, world, records, saved, sync } = await setup();
		world.inbox = [
			{ id: "thr_a", days: 1 },
			{ id: "thr_b", days: 1 },
			{ id: "thr_c", days: 1 },
		];
		await sync.run();
		expect(await saved.read("mail.get_thread", { thread_id: "thr_c" })).not.toBeNull();
		// The three threads have the same count and labels. The meta rows must not show that: each tag is different.
		const tags = [...records.meta.values()].filter((meta) => meta.kind === "mail.get_thread").map((meta) => meta.tag);
		expect(new Set(tags).size).toBe(3);

		// thr_c left the inbox, and the second page of the inbox chain is gone.
		world.inbox = [
			{ id: "thr_a", days: 1 },
			{ id: "thr_b", days: 1 },
		];
		world.version = 2;
		clock.now += OFFLINE_LIMITS.syncIntervalMs;
		await sync.run();
		expect(await saved.read("mail.get_thread", { thread_id: "thr_c" })).toBeNull();
		expect(await saved.read("mail.get_thread", { thread_id: "thr_a" })).not.toBeNull();
	});

	it.each([0, 1] as const)(
		"saves each whole week at the two ends of the calendar window in the zone of the page (first day %i)",
		async (firstDay) => {
			const zone = "America/Los_Angeles";
			const { world, sync, api } = await setup({}, zone);
			await sync.run();
			world.down = true;
			const today = zonedDate(NOW, zone);
			for (const date of [
				addDays(today, -7 * OFFLINE_LIMITS.calendarWeeksBack),
				addDays(today, 7 * OFFLINE_LIMITS.calendarWeeksAhead),
			]) {
				const period = periodOf("week", date, zone, firstDay);
				const answer = await api("calendar.list_events", {
					time_min: period.timeMin,
					time_max: period.timeMax,
					time_zone: zone,
					limit: CALENDAR_LIMITS.pageSize,
				});
				expect(savedAt(answer), date).not.toBeNull();
			}
			world.down = false;
		},
	);

	it("reads the calendar window again only after a change", async () => {
		const { world, count, sync } = await setup();
		await sync.run();
		expect(count("calendar.list_events")).toBe(1);
		await sync.run();
		expect(count("calendar.list_events")).toBe(1);
		world.changes = { cursor: "c2", changes: [{ event_id: "evt_1" }] };
		await sync.run();
		expect(count("calendar.list_events")).toBe(2);
	});

	it("removes each record older than the age limit, then the oldest records over the size limit", async () => {
		const { clock, records, saved } = await setup();
		const api = saved.wrap((async () => ({ labels: [{ id: "x".repeat(400) }] })) as unknown as Call) as unknown as (
			name: string,
			input?: Answer,
		) => Promise<Answer>;
		const old = { mailbox_id: "mbx_old" };
		await api("mail.list_labels", old);
		clock.now += 31 * DAY;
		for (const id of ["mbx_1", "mbx_2", "mbx_3"]) {
			await api("mail.list_labels", { mailbox_id: id });
			await saved.settled();
			clock.now += 1000;
		}
		const size = [...records.meta.values()].find((meta) => meta.at > NOW)?.size ?? 0;
		await saved.enforceLimits({ recordDays: 30, totalBytes: size * 2 });
		expect(await saved.read("mail.list_labels", old)).toBeNull();
		expect(await saved.read("mail.list_labels", { mailbox_id: "mbx_1" })).toBeNull();
		expect(await saved.read("mail.list_labels", { mailbox_id: "mbx_2" })).not.toBeNull();
		expect(await saved.read("mail.list_labels", { mailbox_id: "mbx_3" })).not.toBeNull();
	});
});

describe("mergeRoomChanges", () => {
	it("applies a deleted message of changed_after, and keeps the newest messages of the limit", () => {
		const page = { messages: [message(1), message(2), message(3)], version: 3, has_more: false };
		const merged = mergeRoomChanges(
			page,
			[
				message(2, { deleted: true, text: "", version: 4 }),
				message(4, { version: 5 }),
				// A reply that is not in the room list does not go into the page.
				message(5, { parent_id: "m1", version: 6 }),
			],
			6,
			3,
		);
		expect(merged.messages.map((item) => [item.id, item.text])).toEqual([
			["m2", ""],
			["m3", "Text 3"],
			["m4", "Text 4"],
		]);
		expect(merged).toMatchObject({ version: 6, has_more: true });
	});
});

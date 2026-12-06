import type { ChatFollowedThread, ChatMessage, ChatRoom, Notification } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import {
	greeting,
	homeActivity,
	homeRooms,
	homeThreads,
	newestOfKind,
	repliers,
	shownRooms,
	snippet,
	snippetAuthor,
	summaryLine,
	threadTarget,
	timeBucket,
	unreadText,
	whenLabel,
} from "../src/features/chat/home.ts";

function room(id: string, fields: Partial<ChatRoom> = {}): ChatRoom {
	return {
		id,
		kind: "public",
		name: id,
		topic: "",
		peer: null,
		peers: [],
		created_at: "2026-01-01T09:00:00.000Z",
		created_by: { principal_id: "prn_1", kind: "human", display_name: "Ada Lovelace" },
		member_count: 2,
		role: "member",
		last_seq: 1,
		last_message_at: "2026-03-01T09:00:00.000Z",
		last_read_seq: 0,
		unread: false,
		unread_count: 0,
		mention_count: 0,
		version: 1,
		starred: false,
		archived_at: null,
		posting_policy: "members",
		can_post: true,
		retention_days: null,
		open_to_agents: false,
		open_to_service_accounts: false,
		...fields,
	};
}

const unread = (id: string, at: string, fields: Partial<ChatRoom> = {}) =>
	room(id, { unread: true, unread_count: 1, last_message_at: at, ...fields });
const ids = (rooms: readonly ChatRoom[]) => rooms.map((listed) => listed.id);

describe("greeting", () => {
	it("changes at 5:00, 12:00 and 18:00 on the clock of the device", () => {
		const at = (hour: number, minute = 0) => greeting("Nadia Rahman", new Date(2026, 2, 4, hour, minute));
		expect(at(4, 59)).toBe("Good evening, Nadia");
		expect(at(5)).toBe("Good morning, Nadia");
		expect(at(11, 59)).toBe("Good morning, Nadia");
		expect(at(12)).toBe("Good afternoon, Nadia");
		expect(at(17, 59)).toBe("Good afternoon, Nadia");
		expect(at(18)).toBe("Good evening, Nadia");
	});

	it("has no comma for a person without a name", () => {
		expect(greeting("  ", new Date(2026, 2, 4, 9))).toBe("Good morning");
	});
});

describe("homeRooms", () => {
	it("puts a mention first, then a direct message, then the other rooms, each with the newest message first", () => {
		const lists = homeRooms([
			unread("old-room", "2026-03-01T09:00:00.000Z"),
			unread("new-room", "2026-03-03T09:00:00.000Z"),
			unread("dm", "2026-03-01T08:00:00.000Z", { kind: "dm" }),
			unread("group", "2026-03-02T08:00:00.000Z", { kind: "group_dm" }),
			unread("mention", "2026-02-01T09:00:00.000Z", { mention_count: 1 }),
		]);
		expect(ids(lists.unread)).toEqual(["mention", "group", "dm", "new-room", "old-room"]);
		expect(lists.recent).toEqual([]);
	});

	it("puts the read rooms in the recent list with the newest message first, and a room without a message last", () => {
		const lists = homeRooms([
			room("empty", { last_seq: 0, last_message_at: null, created_at: "2026-03-09T09:00:00.000Z" }),
			room("older", { last_message_at: "2026-03-01T09:00:00.000Z" }),
			room("newer", { last_message_at: "2026-03-02T09:00:00.000Z" }),
			unread("unread", "2026-03-03T09:00:00.000Z"),
		]);
		expect(ids(lists.recent)).toEqual(["newer", "older", "empty"]);
		expect(ids(lists.unread)).toEqual(["unread"]);
	});

	it("leaves out an archived room and a room that the person did not join", () => {
		const lists = homeRooms([
			room("archived", { archived_at: "2026-03-02T09:00:00.000Z", unread: true }),
			room("not-joined", { role: null }),
			room("joined"),
		]);
		expect(lists.joined).toBe(1);
		expect(ids([...lists.unread, ...lists.recent])).toEqual(["joined"]);
	});
});

describe("shownRooms", () => {
	const lists = {
		unread: ["u1", "u2", "u3"].map((id) => room(id, { unread: true })),
		recent: ["r1", "r2", "r3"].map((id) => room(id)),
	};

	it("gives the recent rooms the rows that the unread rooms do not use", () => {
		const shown = shownRooms(lists, false, 4);
		expect(ids(shown.unread)).toEqual(["u1", "u2", "u3"]);
		expect(ids(shown.recent)).toEqual(["r1"]);
		expect(shown.moreUnread).toBe(0);
	});

	it("counts the unread rooms without a row, and shows each of them after Show more", () => {
		const cut = shownRooms(lists, false, 2);
		expect(ids(cut.unread)).toEqual(["u1", "u2"]);
		expect(cut.recent).toEqual([]);
		expect(cut.moreUnread).toBe(1);
		const all = shownRooms(lists, true, 2);
		expect(ids(all.unread)).toEqual(["u1", "u2", "u3"]);
		expect(all.moreUnread).toBe(0);
	});
});

describe("unreadText", () => {
	it("names the mentions before the messages, and says when a count stopped at 100", () => {
		expect(unreadText({ unread_count: 1, mention_count: 0 })).toBe("1 unread message");
		expect(unreadText({ unread_count: 6, mention_count: 2 })).toBe("2 mentions of you, 6 unread messages");
		expect(unreadText({ unread_count: 100, mention_count: 1 })).toBe("1 mention of you, 100 or more unread messages");
	});
});

describe("summaryLine", () => {
	it("names the conversations and the threads that have something new", () => {
		expect(summaryLine({ unreadRooms: 0, unreadThreads: 0 })).toBe("You are up to date.");
		expect(summaryLine({ unreadRooms: 1, unreadThreads: 0 })).toBe("You have new messages in 1 conversation.");
		expect(summaryLine({ unreadRooms: 0, unreadThreads: 2 })).toBe("You have new replies in 2 threads.");
		expect(summaryLine({ unreadRooms: 3, unreadThreads: 100 })).toBe(
			"You have new messages in 3 conversations and new replies in 100 or more threads.",
		);
	});
});

describe("timeBucket", () => {
	const now = new Date(2026, 2, 10, 0, 5);
	const local = (day: number, hour: number, minute = 0) => new Date(2026, 2, day, hour, minute).toISOString();

	it("counts days of the calendar, not periods of 24 hours", () => {
		// 10 minutes before `now`, on the day before.
		expect(timeBucket(local(9, 23, 55), now)).toBe("yesterday");
		expect(timeBucket(local(10, 0, 1), now)).toBe("today");
		expect(timeBucket(local(8, 23, 59), now)).toBe("week");
		expect(timeBucket(local(4, 0, 0), now)).toBe("week");
		expect(timeBucket(local(3, 23, 59), now)).toBe("older");
	});

	it("takes a time after now as today, and a time that is no date as older", () => {
		expect(timeBucket(local(11, 9), now)).toBe("today");
		expect(timeBucket("no date", now)).toBe("older");
	});

	it("gives a row of the day before the word Yesterday, and a row that is no date no text", () => {
		expect(whenLabel(local(9, 12), now)).toBe("Yesterday");
		expect(whenLabel("no date", now)).toBe("");
	});
});

function message(seq: number, fields: Partial<ChatMessage> = {}): ChatMessage {
	return {
		id: `msg_${seq}`,
		seq,
		text: `text ${seq}`,
		deleted: false,
		files: [],
		call: null,
		author: { principal_id: "prn_chidi", kind: "human", display_name: "Chidi Okonkwo" },
		...fields,
	} as ChatMessage;
}

describe("snippet", () => {
	it("makes one line of the text, and cuts a long text", () => {
		expect(snippet(message(1, { text: "  two\n\nlines\tof text " }))).toBe("two lines of text");
		const long = snippet(message(1, { text: "a".repeat(500) }));
		expect(long).toHaveLength(201);
		expect(long.endsWith("…")).toBe(true);
	});

	it("names what a message without text has, and shows no text of a deleted message", () => {
		const files = [{}, {}] as ChatMessage["files"];
		expect(snippet(message(1, { text: "", files }))).toBe("2 files");
		expect(snippet(message(1, { text: "", call: {} as ChatMessage["call"] }))).toBe("A call");
		expect(snippet(message(1, { text: "", deleted: true, files }))).toBe("This message was deleted.");
	});
});

describe("snippetAuthor", () => {
	it("says You for the person, the first name in a room, and nothing for the other member of a direct message", () => {
		expect(snippetAuthor(message(1), { kind: "public" }, "prn_chidi")).toBe("You");
		expect(snippetAuthor(message(1), { kind: "public" }, "prn_nadia")).toBe("Chidi");
		expect(snippetAuthor(message(1), { kind: "group_dm" }, "prn_nadia")).toBe("Chidi");
		expect(snippetAuthor(message(1), { kind: "dm" }, "prn_nadia")).toBeNull();
		expect(snippetAuthor(message(1), { kind: "dm" }, "prn_chidi")).toBe("You");
		expect(snippetAuthor(message(1, { deleted: true }), { kind: "public" }, "prn_nadia")).toBeNull();
	});
});

function thread(roomId: string, messageId: string, unreadCount: number): ChatFollowedThread {
	return {
		room: room(roomId),
		message_id: messageId,
		last_reply_at: "2026-03-01T09:00:00.000Z",
		unread_count: unreadCount,
	};
}

describe("homeThreads", () => {
	const keys = (threads: readonly ChatFollowedThread[]) => threads.map((listed) => listed.message_id);

	it("puts the threads with new replies first, and keeps the order of the list in each group", () => {
		const picked = homeThreads(
			[thread("a", "read-1", 0), thread("a", "new-1", 2), thread("b", "read-2", 0), thread("b", "new-2", 1)],
			false,
			3,
		);
		expect(keys(picked.shown)).toEqual(["new-1", "new-2", "read-1"]);
		expect(picked.more).toBe(true);
	});

	it("shows a thread one time when two pages of the list have it", () => {
		const picked = homeThreads([thread("a", "m1", 1), thread("a", "m1", 1), thread("b", "m1", 0)], false, 4);
		expect(picked.shown.map((listed) => `${listed.room.id}/${listed.message_id}`)).toEqual(["a/m1", "b/m1"]);
		expect(picked.more).toBe(false);
	});

	it("says that more threads exist when the list has a next page", () => {
		expect(homeThreads([thread("a", "m1", 0)], true, 4).more).toBe(true);
	});
});

describe("threadTarget", () => {
	it("opens the thread at the oldest loaded reply after the read marker", () => {
		expect(threadTarget([message(9), message(5), message(7)], 5)).toBe(7);
	});

	it("opens the thread at the newest reply when the person read each loaded reply", () => {
		expect(threadTarget([message(5), message(7)], 7)).toBe(7);
	});

	it("skips a deleted reply, and has no reply when none stays", () => {
		expect(threadTarget([message(5), message(7, { deleted: true }), message(9)], 5)).toBe(9);
		expect(threadTarget([message(5, { deleted: true })], 0)).toBeNull();
		expect(threadTarget([], 0)).toBeNull();
	});
});

describe("repliers", () => {
	const chidi = { principal_id: "prn_chidi", display_name: "Chidi Okonkwo" };
	const meiling = { principal_id: "prn_meiling", display_name: "Mei-Ling Zhou" };
	const nadia = { principal_id: "prn_nadia", display_name: "Nadia Rahman" };

	it("joins the first names, and says you for the person", () => {
		expect(repliers([], "prn_nadia")).toBe("");
		expect(repliers([chidi], "prn_nadia")).toBe("Replies from Chidi");
		expect(repliers([chidi, nadia], "prn_nadia")).toBe("Replies from Chidi and you");
		expect(repliers([chidi, meiling, nadia], "prn_x")).toBe("Replies from Chidi, Mei-Ling and Nadia");
	});
});

describe("homeActivity", () => {
	const item = (id: string, kind: Notification["kind"], minute: number) =>
		({ id, kind, created_at: `2026-12-04T10:${String(minute).padStart(2, "0")}:00.000Z` }) as Notification;

	it("keeps the items about one message, newest first, and leaves the replies to the threads", () => {
		const shown = homeActivity(
			[
				item("1", "reply", 59),
				item("2", "mention", 58),
				item("3", "member_request", 57),
				item("4", "reaction", 56),
				item("5", "calendar_reminder", 55),
				item("6", "reminder", 54),
				item("7", "card_action", 53),
				item("8", "mention", 52),
			],
			4,
		);
		expect(shown.map((kept) => kept.id)).toEqual(["2", "4", "6", "7"]);
	});

	it("merges one read for each kind into the order of the feed, and shows an item once", () => {
		const mentions = [item("m2", "mention", 50), item("m1", "mention", 10)];
		const reactions = [item("r2", "reaction", 40), item("r1", "reaction", 40)];
		const reminders = [item("m2", "mention", 50), item("d1", "reminder", 30)];
		const shown = homeActivity([...mentions, ...reactions, ...reminders], 4);
		expect(shown.map((kept) => kept.id)).toEqual(["m2", "r2", "r1", "d1"]);
	});
});

describe("newestOfKind", () => {
	const mention = (id: string) => ({ id, kind: "mention" }) as Notification;

	it("reads on while the server removed the items of deleted messages from a page", async () => {
		// The first page had 4 items of deleted messages: the server removed them and returned no item.
		const pages = [
			{ items: [], next_cursor: "c1" },
			{ items: [mention("a"), mention("b")], next_cursor: "c2" },
			{ items: [mention("c"), mention("d")], next_cursor: "c3" },
		];
		const inputs: unknown[] = [];
		const found = await newestOfKind(async (input) => {
			inputs.push(input);
			return pages[inputs.length - 1] ?? { items: [], next_cursor: null };
		}, "mention");
		expect(found.map((item) => item.id)).toEqual(["a", "b", "c", "d"]);
		// A read after the first asks for a full page, so a feed of many such items costs few reads.
		expect(inputs).toEqual([
			{ kind: "mention", limit: 4 },
			{ kind: "mention", limit: 100, cursor: "c1" },
			{ kind: "mention", limit: 100, cursor: "c2" },
		]);
	});

	it("stops at the end of the feed, and when a newer read starts", async () => {
		const short = await newestOfKind(async () => ({ items: [mention("a")], next_cursor: null }), "reaction");
		expect(short.map((item) => item.id)).toEqual(["a"]);

		let calls = 0;
		const stopped = await newestOfKind(
			async () => {
				calls += 1;
				return { items: [], next_cursor: "more" };
			},
			"mention",
			4,
			() => calls >= 2,
		);
		expect(stopped).toEqual([]);
		expect(calls).toBe(2);
	});
});

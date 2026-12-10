import type { Notification } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import { listInput, showsIn, targetOf } from "../src/features/notifications/notifications.ts";

const envelope = {
	id: "chat:1",
	actor: { principal_id: "prn_b", kind: "agent", display_name: "Bot" },
	preview: "Done",
	untrusted: false,
	created_at: "2030-10-22T15:50:00.000Z",
	read_at: null,
} as const;

describe("the Notifications page", () => {
	// A product filter must ask the server for that product only. A wrong field returns each product, or nothing.
	it("asks notifications.list for the filter of the page, and keeps the cursor of the next page", () => {
		expect(listInput("all")).toEqual({ filter: "all" });
		expect(listInput("unread")).toEqual({ filter: "unread" });
		expect(listInput("decisions", "c1")).toEqual({ filter: "decisions", cursor: "c1" });
		expect(listInput("mail")).toEqual({ source: "mail" });
		expect(listInput("chat", "c2")).toEqual({ source: "chat", cursor: "c2" });
	});

	// A reply opens its thread, at the reply. A link to the room alone would not show the reply.
	it("opens a reply in its thread, a message in its room, and a reminder of an event in the week of the event", () => {
		const message = {
			room_id: "rm_1",
			room_name: "launch",
			message_id: "msg_9",
			parent_id: null,
			seq: 9,
			parent_seq: null,
		};
		const mention: Notification = { ...envelope, kind: "mention", source: "chat", needs_decision: false, ...message };
		const reply: Notification = { ...mention, kind: "reply", parent_id: "msg_4", parent_seq: 4 };
		expect(targetOf(mention)).toBe("/chat/rm_1/9");
		expect(targetOf(reply)).toBe("/chat/rm_1/4/9");
		const reminder: Notification = {
			...envelope,
			kind: "calendar_reminder",
			source: "calendar",
			needs_decision: false,
			event: {
				event_id: "evt_1",
				occurrence_id: null,
				title: "Standup",
				start: "2030-10-23T03:00:00.000Z",
				minutes: 10,
			},
		};
		// The date is the day of the start in the time zone of the browser.
		expect(targetOf(reminder, "America/Los_Angeles")).toBe("/calendar/week/2030-10-22");
		const approval: Notification = {
			...envelope,
			kind: "mail_approval",
			source: "mail",
			needs_decision: true,
			draft: { draft_id: "drf_1", mailbox_id: "prn_b" },
		};
		expect(targetOf(approval)).toBeNull();
	});

	// A job opens its thread. The own mailbox has no id in the paths of Mail: a path with it opens a wrong mailbox.
	it("opens the thread of a job: in the own mailbox without its id, in a team mailbox with it, and the room of a chat job", () => {
		const assignment = {
			assignment_id: "asg_1",
			kind: "kickoff",
			state: "done",
			source_kind: "mail_thread",
			source_owner_id: "prn_a",
			source_thread_id: "thr_1",
		} as const;
		const mailJob: Notification = {
			...envelope,
			kind: "mail_assignment",
			source: "mail",
			needs_decision: false,
			assignment,
		};
		expect(targetOf(mailJob, "UTC", "prn_a")).toBe("/mail/all/thr_1");
		const teamJob: Notification = { ...mailJob, assignment: { ...assignment, source_owner_id: "tmb_1" } };
		expect(targetOf(teamJob, "UTC", "prn_a")).toBe("/mail/team/tmb_1/all/thr_1");
		const chatJob: Notification = {
			...envelope,
			kind: "chat_assignment",
			source: "chat",
			needs_decision: false,
			assignment: { ...assignment, source_kind: "chat_thread", source_owner_id: "rm_1", source_thread_id: "cmsg_1" },
		};
		expect(targetOf(chatJob)).toBe("/chat/rm_1");
	});

	// After Mark all read, the filter Unread must empty. Each other filter keeps its items.
	it("keeps a read item in each filter but Unread", () => {
		expect(showsIn("unread", { read_at: "2030-10-22T16:00:00.000Z" })).toBe(false);
		expect(showsIn("decisions", { read_at: "2030-10-22T16:00:00.000Z" })).toBe(true);
		expect(showsIn("unread", { read_at: null })).toBe(true);
	});
});

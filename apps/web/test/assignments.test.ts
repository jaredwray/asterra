import type { Assignment, AssignmentInvitation, AssignmentReply } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import { invitationText, replyText, waitingText, waitsOnMe } from "../src/features/assignments/assignments.ts";

// The panel of the job of a thread must say who must act, and if the reply and the invitation went out. A wrong
// text tells the team that an invitation went out when it did not.

const ada = { principal_id: "prn_a", display_name: "Ada" };
const cy = { principal_id: "prn_c", display_name: "Cy" };
const bot = { principal_id: "prn_b", kind: "agent", display_name: "Bot" } as const;

const reply = (fields: Partial<AssignmentReply>): AssignmentReply => ({
	draft_id: "drf_1",
	mailbox_id: "prn_a",
	status: "approved",
	decided_by: null,
	message_id: "msg_1",
	delivery: null,
	...fields,
});

const invitation = (fields: Partial<AssignmentInvitation>): AssignmentInvitation => ({
	calendar_id: "prn_a",
	event_id: "evt_1",
	exists: true,
	start: "2030-01-08T15:00:00.000Z",
	end: "2030-01-08T15:30:00.000Z",
	internal_attendees: 0,
	external_invited: 2,
	external_sent: 2,
	went_out: true,
	...fields,
});

describe("the job of a thread", () => {
	it("names who must act, and tells an approver that the reply waits on them", () => {
		const approval: Pick<Assignment, "state" | "waiting_on"> = {
			state: "open",
			waiting_on: { kind: "approval", approvers: [ada, cy] },
		};
		expect(waitingText(approval, "prn_x")).toBe("Waiting on the approval of Ada or Cy.");
		expect(waitingText(approval, "prn_c")).toBe("Waiting on your approval of the reply.");
		expect(waitsOnMe(approval, "prn_c")).toBe(true);
		expect(waitsOnMe(approval, "prn_x")).toBe(false);
		expect(waitingText({ state: "open", waiting_on: { kind: "assignee", principal: bot } }, "prn_a")).toBe(
			"Waiting on Bot.",
		);
		expect(waitingText({ state: "canceled", waiting_on: { kind: "nobody" } }, "prn_a")).toBe(
			"Nobody: the job is canceled.",
		);
	});

	it("says that the reply went out only when no recipient failed or waits", () => {
		expect(replyText(reply({ delivery: { queued: 0, sent: 2, failed: 0 } }))).toBe(
			"The reply went out to 2 recipients.",
		);
		expect(replyText(reply({ delivery: { queued: 1, sent: 1, failed: 0 } }))).toBe(
			"The reply waits in the outbox for 1 recipient.",
		);
		expect(replyText(reply({ delivery: { queued: 0, sent: 1, failed: 1 } }))).toBe(
			"The reply did not go to 1 recipient.",
		);
		expect(replyText(reply({ status: "pending", message_id: null }))).toBe("The reply waits for an approval.");
		expect(replyText(reply({ status: "rejected", decided_by: ada }))).toBe("Ada rejected the reply.");
	});

	it("says that the invitation went out only when the calendar says so", () => {
		expect(invitationText(invitation({}))).toBe("The invitation went out.");
		expect(invitationText(invitation({ external_sent: 1, went_out: false }))).toBe(
			"The invitation did not go out yet: 1 of 2 invitations by mail left the outbox.",
		);
		expect(invitationText(invitation({ exists: false, went_out: false }))).toBe(
			"The calendar does not have the event.",
		);
		expect(invitationText(invitation({ exists: null, went_out: false }))).toBe("The calendar did not answer.");
		expect(invitationText(invitation({ external_invited: 0, external_sent: 0, went_out: false }))).toBe(
			"The event has no attendees.",
		);
	});
});

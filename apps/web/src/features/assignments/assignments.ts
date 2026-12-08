import type { Assignment, AssignmentInvitation, AssignmentReply, AssignmentState } from "@asterra/contracts";

// The text rules of the assignment panel, without the DOM. The panel shows who has the job of a thread, what
// waits on whom, and what became of the reply and of the invitation, as the server reads them now.

const STATE_TEXT: Record<AssignmentState, string> = {
	open: "Open",
	done: "Done",
	failed: "Failed",
	canceled: "Canceled",
};

/** The name of the recorded state. */
export function stateText(state: AssignmentState): string {
	return STATE_TEXT[state];
}

/** A list of names: "Ada", "Ada or Cy", "Ada, Cy or Bo". */
function orList(names: readonly string[]): string {
	if (names.length <= 1) return names[0] ?? "";
	return `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

/** Who must do the next step. `selfId` is the person who reads the panel. */
export function waitingText(assignment: Pick<Assignment, "waiting_on" | "state">, selfId: string): string {
	const waiting = assignment.waiting_on;
	switch (waiting.kind) {
		case "nobody":
			return assignment.state === "canceled" ? "Nobody: the job is canceled." : "Nobody: the job is closed.";
		case "assignee":
			return `Waiting on ${waiting.principal.display_name}.`;
		case "approval": {
			if (waiting.approvers.some((person) => person.principal_id === selfId)) {
				return "Waiting on your approval of the reply.";
			}
			const names = waiting.approvers.map((person) => person.display_name);
			return names.length === 0
				? "Waiting on an approval of the reply."
				: `Waiting on the approval of ${orList(names)}.`;
		}
	}
}

/** True when the reply waits for a decision of the person who reads the panel. */
export function waitsOnMe(assignment: Pick<Assignment, "waiting_on">, selfId: string): boolean {
	return (
		assignment.waiting_on.kind === "approval" &&
		assignment.waiting_on.approvers.some((person) => person.principal_id === selfId)
	);
}

function count(n: number, one: string, many: string): string {
	return `${n} ${n === 1 ? one : many}`;
}

/** What became of the reply. */
export function replyText(reply: AssignmentReply): string {
	switch (reply.status) {
		case "pending":
			return "The reply waits for an approval.";
		case "rejected":
			return reply.decided_by ? `${reply.decided_by.display_name} rejected the reply.` : "The reply was rejected.";
		case "canceled":
			return "The agent canceled the reply.";
		case "unknown":
			return "The reply cannot be found.";
		case "approved": {
			const delivery = reply.delivery;
			if (!delivery) return "The reply is approved and goes out.";
			if (delivery.failed > 0) return `The reply did not go to ${count(delivery.failed, "recipient", "recipients")}.`;
			if (delivery.queued > 0)
				return `The reply waits in the outbox for ${count(delivery.queued, "recipient", "recipients")}.`;
			return `The reply went out to ${count(delivery.sent, "recipient", "recipients")}.`;
		}
	}
}

/** True when the reply went out, or goes out with no error. */
export function replyOk(reply: AssignmentReply): boolean {
	return reply.status === "approved" && (reply.delivery === null || reply.delivery.failed === 0);
}

/** What became of the invitation. */
export function invitationText(invitation: AssignmentInvitation): string {
	if (invitation.exists === null) return "The calendar did not answer.";
	if (!invitation.exists) return "The calendar does not have the event.";
	if (invitation.went_out) return "The invitation went out.";
	if (invitation.internal_attendees + invitation.external_invited === 0) return "The event has no attendees.";
	return `The invitation did not go out yet: ${invitation.external_sent} of ${count(invitation.external_invited, "invitation", "invitations")} by mail left the outbox.`;
}

/** A time range for the panel, in the time zone of the browser. */
export function timeRangeText(range: { start: string; end: string }, locale = "en-US"): string {
	const start = new Date(range.start);
	const end = new Date(range.end);
	const day = start.toLocaleDateString(locale, { weekday: "short", month: "short", day: "numeric" });
	const time = (date: Date) => date.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
	return `${day}, ${time(start)} to ${time(end)}`;
}

const ACTION_TEXT: Record<Assignment["steps"][number]["action"], string> = {
	created: "assigned the job",
	reported: "reported",
	time_proposed: "proposed a time",
	agenda_linked: "linked the agenda",
	draft_linked: "linked the reply",
	event_linked: "linked the invitation",
	done: "closed the job as done",
	failed: "closed the job as failed",
	canceled: "canceled the job",
};

/** One line of the log, after the name of its actor. */
export function stepText(action: Assignment["steps"][number]["action"]): string {
	return ACTION_TEXT[action];
}

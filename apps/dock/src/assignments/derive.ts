import type {
	Actor,
	Assignment,
	AssignmentInvitation,
	AssignmentReply,
	AssignmentSummary,
	AssignmentWaitingOn,
	DraftApprover,
} from "@asterra/contracts";
import { invitationStateOf } from "../calendar/index.ts";
import { getPrincipals } from "../identity/index.ts";
import { draftState } from "../mail/index.ts";
import { log } from "../platform/index.ts";
import type { AssignmentRow, StepRow } from "./store.ts";

// The output of an assignment. The recorded state comes from the row. The state of the reply and of the invitation
// comes from the mailbox and the calendar at each read, and is never stored: a person sees if the mail and the
// invitation went out, not only what the agent reported.

/** The actor of an id that the directory does not have now, for example a deleted principal. */
function unknownActor(id: string): Actor {
	return { principal_id: id, kind: "human", display_name: "Deleted account" };
}

/** The actors of the ids, by id. */
export async function actorsOf(db: D1Database, ids: Iterable<string>): Promise<Map<string, Actor>> {
	const unique = [...new Set(ids)];
	const found = await getPrincipals(db, unique);
	const actors = new Map<string, Actor>();
	for (const principal of found) {
		actors.set(principal.id, {
			principal_id: principal.id,
			kind: principal.kind,
			display_name: principal.display_name,
		});
	}
	return actors;
}

function actorOf(actors: Map<string, Actor>, id: string): Actor {
	return actors.get(id) ?? unknownActor(id);
}

/** The ids of the principals that the summary of a row names. */
export function idsOfRow(row: AssignmentRow): string[] {
	return [row.assignee_id, row.assigned_by, ...(row.closed_by ? [row.closed_by] : [])];
}

/** The summary of an assignment: the recorded fields only. */
export function toSummary(row: AssignmentRow, actors: Map<string, Actor>): AssignmentSummary {
	return {
		id: row.id,
		kind: row.kind,
		source: { kind: row.source_kind, owner_id: row.source_owner_id, thread_id: row.source_thread_id },
		assignee: actorOf(actors, row.assignee_id),
		assigned_by: actorOf(actors, row.assigned_by),
		instructions: row.instructions,
		state: row.state,
		result_note: row.result_note,
		links: {
			proposed_time:
				row.proposed_start && row.proposed_end ? { start: row.proposed_start, end: row.proposed_end } : null,
			agenda:
				row.agenda_space_id && row.agenda_item_id
					? { space_id: row.agenda_space_id, item_id: row.agenda_item_id }
					: null,
			draft: row.draft_id && row.draft_mailbox_id ? { draft_id: row.draft_id, mailbox_id: row.draft_mailbox_id } : null,
			event:
				row.event_id && row.event_calendar_id ? { calendar_id: row.event_calendar_id, event_id: row.event_id } : null,
		},
		created_at: row.created_at,
		updated_at: row.updated_at,
		closed_at: row.closed_at,
		closed_by: row.closed_by ? actorOf(actors, row.closed_by) : null,
		untrusted: true,
	};
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

type Replied = { reply: AssignmentReply; approvers: DraftApprover[] };

/** The reply as the mailbox has it now. A mailbox that does not answer gives `unknown`. */
async function replyOf(env: Env, draftId: string, mailboxId: string): Promise<Replied> {
	const empty = { draft_id: draftId, mailbox_id: mailboxId, decided_by: null, message_id: null, delivery: null };
	try {
		const state = await draftState(env, mailboxId, draftId);
		if (!state) return { reply: { ...empty, status: "unknown" } satisfies AssignmentReply, approvers: [] };
		return {
			reply: {
				...empty,
				status: state.status,
				decided_by: state.decidedBy,
				message_id: state.messageId,
				delivery: state.delivery,
			} satisfies AssignmentReply,
			approvers: state.approvers,
		};
	} catch (error) {
		log("warn", "assignments: the mailbox of a linked draft did not answer", { error: errorText(error) });
		return { reply: { ...empty, status: "unknown" } satisfies AssignmentReply, approvers: [] };
	}
}

/** The invitation as the calendar has it now. A calendar that does not answer gives `exists: null`. */
async function invitationOf(env: Env, calendarId: string, eventId: string): Promise<AssignmentInvitation> {
	const empty = {
		calendar_id: calendarId,
		event_id: eventId,
		start: null,
		end: null,
		internal_attendees: 0,
		external_invited: 0,
		external_sent: 0,
		went_out: false,
	};
	try {
		const state = await invitationStateOf(env, calendarId, eventId);
		if (!state.exists) return { ...empty, exists: false };
		const attendees = state.internalAttendees + state.externalInvited;
		return {
			...empty,
			exists: true,
			start: state.start === null ? null : new Date(state.start).toISOString(),
			end: state.end === null ? null : new Date(state.end).toISOString(),
			internal_attendees: state.internalAttendees,
			external_invited: state.externalInvited,
			external_sent: state.externalSent,
			went_out: attendees > 0 && state.externalSent === state.externalInvited,
		};
	} catch (error) {
		log("warn", "assignments: the calendar of a linked event did not answer", { error: errorText(error) });
		return { ...empty, exists: null };
	}
}

/** What the assignment waits on, from the row and the state of the reply now. */
function waitingOnFrom(row: AssignmentRow, assignee: Actor, replied: Replied | null): AssignmentWaitingOn {
	if (row.state !== "open") return { kind: "nobody" };
	if (replied?.reply.status === "pending") return { kind: "approval", approvers: replied.approvers };
	return { kind: "assignee", principal: assignee };
}

/**
 * What the assignment waits on now, as `assignments.get` gives it. An open assignment with a linked draft reads the
 * mailbox of the draft.
 */
export async function waitingOnOf(env: Env, row: AssignmentRow, assignee: Actor): Promise<AssignmentWaitingOn> {
	if (row.state !== "open") return { kind: "nobody" };
	const replied = row.draft_id && row.draft_mailbox_id ? await replyOf(env, row.draft_id, row.draft_mailbox_id) : null;
	return waitingOnFrom(row, assignee, replied);
}

/** The full assignment: the summary, the log, and the state of the reply and of the invitation now. */
export async function toAssignment(env: Env, row: AssignmentRow, steps: readonly StepRow[]): Promise<Assignment> {
	const actors = await actorsOf(env.DIRECTORY, [...idsOfRow(row), ...steps.map((step) => step.actor_id)]);
	const summary = toSummary(row, actors);
	const [replied, invitation] = await Promise.all([
		row.draft_id && row.draft_mailbox_id ? replyOf(env, row.draft_id, row.draft_mailbox_id) : null,
		row.event_id && row.event_calendar_id ? invitationOf(env, row.event_calendar_id, row.event_id) : null,
	]);
	const waiting_on = waitingOnFrom(row, summary.assignee, replied);
	return {
		...summary,
		steps: steps.map((step) => ({
			id: step.id,
			at: step.at,
			actor: actorOf(actors, step.actor_id),
			action: step.action,
			note: step.note,
		})),
		waiting_on,
		reply: replied?.reply ?? null,
		invitation,
	};
}

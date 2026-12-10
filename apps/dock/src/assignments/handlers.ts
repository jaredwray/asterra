import {
	ASSIGNMENT_LIMITS,
	ASSIGNMENT_SOURCE_KINDS,
	type AssignmentListItem,
	type AssignmentSourceInput,
	type AssignmentSourceKind,
	type OperationName,
	splitIds,
} from "@asterra/contracts";
import { invitationStateOf } from "../calendar/index.ts";
import { type ActivityAssignmentRef, type CallContext, getPrincipal, isAdmin } from "../identity/index.ts";
import { draftState, waitingDraftsFor } from "../mail/index.ts";
import { audit, decodeCursor, encodeCursor, type HandlerMap, log, OperationError } from "../platform/index.ts";
import { assigneeCanRead, canReadSource, checkOwnerAccess, checkSourceAccess, readScopeOf } from "./access.ts";
import { actorsOf, idsOfRow, toAssignment, toSummary, waitingOnOf } from "./derive.ts";
import {
	type AssignmentRow,
	createAssignmentRow,
	endAssignment,
	getAssignmentRow,
	type LinkChanges,
	listAssignmentRows,
	openRowsOfDrafts,
	openRowsOfThreads,
	reportOnAssignment,
	type SourceKey,
	type StepInsert,
	stepsOf,
} from "./store.ts";

export type AssignmentOperation = Extract<OperationName, `assignments.${string}`>;

const NO_ASSIGNMENT = "No assignment has that id, or you cannot read it.";

function sourceKeyOf(input: AssignmentSourceInput): SourceKey {
	return input.kind === "mail_thread"
		? { kind: "mail_thread", ownerId: input.mailbox_id, threadId: input.thread_id }
		: { kind: "chat_thread", ownerId: input.room_id, threadId: input.message_id };
}

function sourceOfRow(row: AssignmentRow): SourceKey {
	return { kind: row.source_kind, ownerId: row.source_owner_id, threadId: row.source_thread_id };
}

/** The kinds of threads whose read scope the credential holds. */
function readableKinds(call: CallContext): AssignmentSourceKind[] {
	return ASSIGNMENT_SOURCE_KINDS.filter((kind) => call.caller.scopes.has(readScopeOf(kind)));
}

function auditOk(call: CallContext, op: AssignmentOperation, target: string): void {
	audit({
		op,
		actor: call.caller.id,
		actorKind: call.caller.kind,
		credential: call.caller.credential,
		target,
		result: "ok",
		requestId: call.requestId,
	});
}

/** The id of the activity item of the assignee for a new job, and of the person for the close. */
function activityId(assignmentId: string, event: "assigned" | "closed"): string {
	return `${assignmentId}:${event}`;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

const KIND_LABEL = { kickoff: "kickoff" } as const;
const SOURCE_LABEL = { mail_thread: "a mail thread", chat_thread: "a chat thread" } as const;

/**
 * Puts an item of an assignment into the activity list of a principal. The write has a fixed id, so a second one
 * changes nothing. The row in the directory is the truth: a failed write stays out of the answer.
 */
async function notify(call: CallContext, row: AssignmentRow, to: string, event: "assigned" | "closed"): Promise<void> {
	const { principal } = call.caller;
	const assignment: ActivityAssignmentRef = {
		assignment_id: row.id,
		kind: row.kind,
		state: row.state,
		source_kind: row.source_kind,
		source_owner_id: row.source_owner_id,
		source_thread_id: row.source_thread_id,
	};
	const preview =
		event === "assigned"
			? `Assigned you a ${KIND_LABEL[row.kind]} job on ${SOURCE_LABEL[row.source_kind]}`
			: `Closed the ${KIND_LABEL[row.kind]} job: ${row.state}`;
	try {
		await call.env.PRINCIPAL.get(call.env.PRINCIPAL.idFromName(to)).recordChatActivity([
			{
				id: activityId(row.id, event),
				kind: row.source_kind === "mail_thread" ? "mail_assignment" : "chat_assignment",
				// The item is not about a message of a room. The field has the id of the assignment.
				room_id: "",
				room_name: null,
				message_id: row.id,
				parent_id: null,
				seq: 0,
				parent_seq: null,
				actor: { principal_id: principal.id, kind: principal.kind, display_name: principal.display_name },
				emoji: null,
				// The server writes the preview. It has no text of the thread and no text of a person.
				preview,
				untrusted: false,
				assignment,
				created_at: Date.now(),
			},
		]);
	} catch (error) {
		log("warn", "assignments: the activity item of an assignment was not written", { error: errorText(error) });
	}
}

/**
 * The assignment that the caller can read: the agent of the assignment, or a principal who can read its thread.
 * The credential must hold the read scope of the product of the thread. Each other caller gets `not_found`.
 */
async function readable(call: CallContext, assignmentId: string): Promise<AssignmentRow> {
	const row = await getAssignmentRow(call.env.DIRECTORY, assignmentId);
	if (!row || !call.caller.scopes.has(readScopeOf(row.source_kind))) {
		throw new OperationError("not_found", NO_ASSIGNMENT);
	}
	if (row.assignee_id === call.caller.id || (await canReadSource(call, sourceOfRow(row)))) return row;
	throw new OperationError("not_found", NO_ASSIGNMENT);
}

/** The assignment of the calling agent. Each other assignment gets `not_found`, and a closed one `conflict`. */
async function ownOpen(call: CallContext, assignmentId: string): Promise<AssignmentRow> {
	const row = await getAssignmentRow(call.env.DIRECTORY, assignmentId);
	if (!row || row.assignee_id !== call.caller.id || !call.caller.scopes.has(readScopeOf(row.source_kind))) {
		throw new OperationError("not_found", NO_ASSIGNMENT);
	}
	if (row.state !== "open") throw new OperationError("conflict", `This assignment is ${row.state}.`);
	return row;
}

/** The full answer of an assignment, read again after a change. */
async function answer(call: CallContext, assignmentId: string) {
	const row = await getAssignmentRow(call.env.DIRECTORY, assignmentId);
	if (!row) throw new OperationError("not_found", NO_ASSIGNMENT);
	return toAssignment(call.env, row, await stepsOf(call.env.DIRECTORY, row.id));
}

/** Checks a draft that an agent links: the mailbox has it, and the agent wrote it. */
async function checkDraft(call: CallContext, draft: { draft_id: string; mailbox_id: string }): Promise<void> {
	const state = await draftState(call.env, draft.mailbox_id, draft.draft_id);
	if (!state || state.senderId !== call.caller.id) {
		throw new OperationError("invalid", "No draft that you wrote has that id in that mailbox.");
	}
}

/** Checks an event that an agent links: the calendar has it as the organizer, and the agent added it. */
async function checkEvent(call: CallContext, event: { calendar_id: string; event_id: string }): Promise<void> {
	const state = await invitationStateOf(call.env, event.calendar_id, event.event_id);
	if (!state.exists || (state.createdBy !== call.caller.id && event.calendar_id !== call.caller.id)) {
		throw new OperationError("invalid", "No event that you added has that id in that calendar.");
	}
}

/** The rows whose thread the caller can read. Each source of the page is checked one time. */
async function withReadableSource(call: CallContext, rows: AssignmentRow[]): Promise<AssignmentRow[]> {
	const keyOf = (row: AssignmentRow) => `${row.source_kind}:${row.source_owner_id}:${row.source_thread_id}`;
	const sources = new Map(rows.map((row) => [keyOf(row), row]));
	const readable = new Set<string>();
	await Promise.all(
		[...sources].map(async ([key, row]) => {
			const source = { kind: row.source_kind, ownerId: row.source_owner_id, threadId: row.source_thread_id };
			if (await canReadSource(call, source)) readable.add(key);
		}),
	);
	return rows.filter((row) => readable.has(keyOf(row)));
}

/** The summaries of the rows, with what each waits on now when `withWaitingOn` is true. */
async function listItems(
	call: CallContext,
	rows: AssignmentRow[],
	withWaitingOn: boolean,
): Promise<AssignmentListItem[]> {
	const actors = await actorsOf(call.env.DIRECTORY, rows.flatMap(idsOfRow));
	const summaries = rows.map((row) => toSummary(row, actors));
	if (!withWaitingOn) return summaries;
	return Promise.all(
		summaries.map(async (summary, index) => ({
			...summary,
			waiting_on: await waitingOnOf(call.env, rows[index] as AssignmentRow, summary.assignee),
		})),
	);
}

/**
 * The open assignments whose reply waits for a decision of the calling person, on threads that the person can read.
 * The drafts come from the rule of `mail.list_pending_drafts`, and the mailbox of each draft tells if it still waits.
 */
async function waitingOnMe(call: CallContext, limit: number): Promise<AssignmentListItem[]> {
	// An agent or a service account never decides a draft.
	if (call.caller.kind !== "human") return [];
	const db = call.env.DIRECTORY;
	const drafts = await waitingDraftsFor(db, { id: call.caller.id, admin: isAdmin(call.caller) });
	const mailboxOf = new Map(drafts.map((draft) => [draft.id, draft.mailbox_id]));
	const candidates = (
		await openRowsOfDrafts(db, { draftIds: [...mailboxOf.keys()], kinds: readableKinds(call) })
	).filter((row) => row.draft_id !== null && mailboxOf.get(row.draft_id) === row.draft_mailbox_id);
	// An admin can decide drafts in mailboxes that the admin cannot read, and a draft can end after the index read. The
	// filters run on each group of candidates, newest first, until the view has `limit` items. The drafts of
	// waitingDraftsFor limit the candidates, so the number of checks has a limit too.
	const found: AssignmentListItem[] = [];
	for (let start = 0; start < candidates.length && found.length < limit; start += ASSIGNMENT_LIMITS.derivedPage) {
		const group = candidates.slice(start, start + ASSIGNMENT_LIMITS.derivedPage);
		const items = await listItems(call, await withReadableSource(call, group), true);
		found.push(...items.filter((item) => item.waiting_on?.kind === "approval"));
	}
	return found.slice(0, limit);
}

export const assignmentHandlers: Pick<HandlerMap<CallContext>, AssignmentOperation> = {
	async "assignments.create"(call, input) {
		const source = sourceKeyOf(input.source);
		await checkSourceAccess(call, source, "write");
		const assignee = await getPrincipal(call.env.DIRECTORY, input.assignee_id);
		if (!assignee) throw new OperationError("not_found", "No agent has the id in assignee_id.");
		if (assignee.kind !== "agent" || assignee.service || assignee.archived_at !== null) {
			throw new OperationError("invalid", "assignee_id must be an agent that is not archived.");
		}
		if (!(await assigneeCanRead(call.env, assignee, source))) {
			throw new OperationError(
				"conflict",
				source.kind === "mail_thread"
					? "The agent cannot read this mailbox. Give it access first: mail.set_delegate for your own mailbox, or directory.add_team_mailbox_member for a team mailbox."
					: "The agent is not a member of this room. Add it first with chat.add_member.",
			);
		}
		const { row, created } = await createAssignmentRow(call.env.DIRECTORY, {
			kind: input.kind,
			source,
			assigneeId: assignee.id,
			assignedBy: call.caller.id,
			instructions: input.instructions ?? null,
		});
		if (created) {
			auditOk(call, "assignments.create", `${row.id}:${assignee.id}`);
			await notify(call, row, row.assignee_id, "assigned");
		}
		return { assignment: await toAssignment(call.env, row, await stepsOf(call.env.DIRECTORY, row.id)), created };
	},

	async "assignments.list"(call, input) {
		if (input.view === "waiting_on_me") {
			return { assignments: await waitingOnMe(call, input.limit ?? ASSIGNMENT_LIMITS.derivedPage), next_cursor: null };
		}
		const withWaitingOn = input.include_waiting_on === "true";
		const limit = input.limit ?? (withWaitingOn ? ASSIGNMENT_LIMITS.derivedPage : ASSIGNMENT_LIMITS.defaultPage);
		let after: { createdAt: string; id: string } | null = null;
		if (input.cursor !== undefined) {
			const decoded = decodeCursor<[string, string]>(input.cursor, ["string", "string"]);
			if (decoded === null) throw new OperationError("invalid", "The cursor is not valid.");
			after = { createdAt: decoded[0], id: decoded[1] };
		}
		let by: Parameters<typeof listAssignmentRows>[1]["by"];
		let kinds = readableKinds(call);
		if (
			input.source_kind !== undefined &&
			input.source_owner_id !== undefined &&
			input.source_thread_id !== undefined
		) {
			const source: SourceKey = {
				kind: input.source_kind,
				ownerId: input.source_owner_id,
				threadId: input.source_thread_id,
			};
			await checkSourceAccess(call, source, "read");
			by = { source };
			kinds = [source.kind];
		} else {
			by = call.caller.kind === "human" ? { assignedBy: call.caller.id } : { assigneeId: call.caller.id };
		}
		const rows = await listAssignmentRows(call.env.DIRECTORY, { by, kinds, state: input.state, after, limit });
		const page = rows.slice(0, limit);
		// A person can lose the access to a thread after the person gave the job. The job then leaves the list of the
		// person, as `assignments.get` gets not_found. The agent keeps its own jobs. The cursor stays on the page.
		const shown = "assignedBy" in by ? await withReadableSource(call, page) : page;
		const last = page[page.length - 1];
		return {
			assignments: await listItems(call, shown, withWaitingOn),
			next_cursor: rows.length > limit && last ? encodeCursor([last.created_at, last.id]) : null,
		};
	},

	async "assignments.list_for_threads"(call, input) {
		await checkOwnerAccess(call, input.source_kind, input.source_owner_id);
		const rows = await openRowsOfThreads(call.env.DIRECTORY, {
			kind: input.source_kind,
			ownerId: input.source_owner_id,
			threadIds: splitIds(input.thread_ids),
		});
		// A deleted thread keeps its row. Each row is checked as for assignments.get, so a known id of a deleted thread
		// gives no marker. Only the threads with an open job are checked.
		const live = await withReadableSource(call, rows);
		const actors = await actorsOf(call.env.DIRECTORY, live.flatMap(idsOfRow));
		return {
			markers: live.map((row) => {
				const summary = toSummary(row, actors);
				return {
					thread_id: row.source_thread_id,
					assignment_id: row.id,
					state: "open" as const,
					assignee: summary.assignee,
					assigned_by: summary.assigned_by,
				};
			}),
		};
	},

	async "assignments.get"(call, input) {
		const row = await readable(call, input.assignment_id);
		return { assignment: await toAssignment(call.env, row, await stepsOf(call.env.DIRECTORY, row.id)) };
	},

	async "assignments.report"(call, input) {
		const row = await ownOpen(call, input.assignment_id);
		if (input.draft) await checkDraft(call, input.draft);
		if (input.event) await checkEvent(call, input.event);
		const links: LinkChanges = {};
		const steps: StepInsert[] = [];
		const actorId = call.caller.id;
		if (input.note !== undefined) steps.push({ actorId, action: "reported", note: input.note });
		if (input.proposed_time) {
			links.proposed = { start: input.proposed_time.start, end: input.proposed_time.end };
			steps.push({ actorId, action: "time_proposed", note: null });
		}
		if (input.agenda) {
			links.agenda = { spaceId: input.agenda.space_id, itemId: input.agenda.item_id };
			steps.push({ actorId, action: "agenda_linked", note: null });
		}
		if (input.draft) {
			links.draft = { draftId: input.draft.draft_id, mailboxId: input.draft.mailbox_id };
			steps.push({ actorId, action: "draft_linked", note: null });
		}
		if (input.event) {
			links.event = { eventId: input.event.event_id, calendarId: input.event.calendar_id };
			steps.push({ actorId, action: "event_linked", note: null });
		}
		const reported = await reportOnAssignment(call.env.DIRECTORY, {
			id: row.id,
			assigneeId: actorId,
			links,
			steps,
			maxSteps: ASSIGNMENT_LIMITS.steps,
		});
		if (!reported) {
			const now = await getAssignmentRow(call.env.DIRECTORY, row.id);
			if (now && now.state !== "open") throw new OperationError("conflict", `This assignment is ${now.state}.`);
			throw new OperationError(
				"conflict",
				`This assignment has ${ASSIGNMENT_LIMITS.steps} log lines, the most. Close it with assignments.close.`,
			);
		}
		auditOk(call, "assignments.report", `${row.id}:${steps.map((step) => step.action).join(",")}`);
		return { assignment: await answer(call, row.id) };
	},

	async "assignments.close"(call, input) {
		const row = await ownOpen(call, input.assignment_id);
		const ended = await endAssignment(call.env.DIRECTORY, {
			id: row.id,
			state: input.outcome,
			actorId: call.caller.id,
			note: input.note ?? null,
		});
		if (!ended) throw new OperationError("conflict", "This assignment is no longer open.");
		auditOk(call, "assignments.close", `${row.id}:${input.outcome}`);
		await notify(call, { ...row, state: input.outcome }, row.assigned_by, "closed");
		return { assignment: await answer(call, row.id) };
	},

	async "assignments.cancel"(call, input) {
		const row = await readable(call, input.assignment_id);
		// A person who can read the thread but cannot change it gets `forbidden`.
		await checkSourceAccess(call, sourceOfRow(row), "write");
		const ended = await endAssignment(call.env.DIRECTORY, {
			id: row.id,
			state: "canceled",
			actorId: call.caller.id,
			note: input.note ?? null,
		});
		if (!ended)
			throw new OperationError(
				"conflict",
				`This assignment is ${row.state === "open" ? "no longer open" : row.state}.`,
			);
		auditOk(call, "assignments.cancel", row.id);
		try {
			await call.env.PRINCIPAL.get(call.env.PRINCIPAL.idFromName(row.assignee_id)).deleteChatActivities([
				activityId(row.id, "assigned"),
			]);
		} catch (error) {
			log("warn", "assignments: the activity item of a canceled assignment stays", { error: errorText(error) });
		}
		return { assignment: await answer(call, row.id) };
	},
};

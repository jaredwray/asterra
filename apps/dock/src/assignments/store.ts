import type { AssignmentKind, AssignmentSourceKind, AssignmentState, AssignmentStepAction } from "@asterra/contracts";
import { newId, OperationError } from "../platform/index.ts";

// The assignments of threads to agents (`assignments` and `assignment_steps` in D1). The list of the jobs of an
// agent goes across mailboxes and rooms, and one record type serves Mail and Chat, so the directory has it, as it
// has the share requests of Drive and the member requests of Chat. The row has ids only. The mailbox or the room
// of the thread still decides each access to the thread (`access.ts`).

/** One assignment as the directory has it. */
export interface AssignmentRow {
	id: string;
	kind: AssignmentKind;
	source_kind: AssignmentSourceKind;
	source_owner_id: string;
	source_thread_id: string;
	assignee_id: string;
	assigned_by: string;
	instructions: string | null;
	state: AssignmentState;
	result_note: string | null;
	draft_id: string | null;
	draft_mailbox_id: string | null;
	event_id: string | null;
	event_calendar_id: string | null;
	agenda_space_id: string | null;
	agenda_item_id: string | null;
	proposed_start: string | null;
	proposed_end: string | null;
	created_at: string;
	updated_at: string;
	closed_at: string | null;
	closed_by: string | null;
}

/** One line of the log of an assignment. */
export interface StepRow {
	id: string;
	assignment_id: string;
	at: string;
	actor_id: string;
	action: AssignmentStepAction;
	note: string | null;
}

/** A line to add to the log. */
export interface StepInsert {
	actorId: string;
	action: AssignmentStepAction;
	note: string | null;
}

const COLUMNS = `id, kind, source_kind, source_owner_id, source_thread_id, assignee_id, assigned_by, instructions, state,
	result_note, draft_id, draft_mailbox_id, event_id, event_calendar_id, agenda_space_id, agenda_item_id, proposed_start,
	proposed_end, created_at, updated_at, closed_at, closed_by`;

/** The source of an assignment: the kind, the mailbox or the room, and the thread. */
export interface SourceKey {
	kind: AssignmentSourceKind;
	ownerId: string;
	threadId: string;
}

/**
 * The insert of a log line that goes in only when the row of the assignment has the `change_id` that the change of
 * the same batch wrote. A call that loses the change to a different call in the same millisecond adds no line. A
 * batch of D1 is one transaction, so the change and its log lines go in together, or none of them.
 */
function stepStatement(
	db: D1Database,
	assignmentId: string,
	at: string,
	changeId: string,
	step: StepInsert,
	seq: number,
) {
	return db
		.prepare(
			`INSERT INTO assignment_steps (id, assignment_id, at, seq, actor_id, action, note)
			SELECT ?1, ?2, ?3, ?8, ?4, ?5, ?6 WHERE EXISTS (SELECT 1 FROM assignments WHERE id = ?2 AND change_id = ?7)`,
		)
		.bind(newId("ast"), assignmentId, at, step.actorId, step.action, step.note, changeId, seq);
}

export async function getAssignmentRow(db: D1Database, id: string): Promise<AssignmentRow | null> {
	return db.prepare(`SELECT ${COLUMNS} FROM assignments WHERE id = ?`).bind(id).first<AssignmentRow>();
}

/**
 * Stores an open assignment of a thread with its first log line, or returns the open assignment that the thread
 * has. `created` is false for an assignment from an earlier call. The unique index on the open assignments of a
 * source makes the two calls safe at the same time.
 */
export async function createAssignmentRow(
	db: D1Database,
	input: {
		kind: AssignmentKind;
		source: SourceKey;
		assigneeId: string;
		assignedBy: string;
		instructions: string | null;
	},
): Promise<{ row: AssignmentRow; created: boolean }> {
	const id = newId("asg");
	const now = new Date().toISOString();
	const [inserted] = await db.batch([
		db
			.prepare(
				`INSERT INTO assignments (id, kind, source_kind, source_owner_id, source_thread_id, assignee_id, assigned_by,
					instructions, state, created_at, updated_at, change_id)
				VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'open', ?9, ?9, ?10)
				ON CONFLICT (source_kind, source_owner_id, source_thread_id) WHERE state = 'open' DO NOTHING`,
			)
			.bind(
				id,
				input.kind,
				input.source.kind,
				input.source.ownerId,
				input.source.threadId,
				input.assigneeId,
				input.assignedBy,
				input.instructions,
				now,
				newId("chg"),
			),
		// The log line goes in only with the row of this call.
		db
			.prepare(
				`INSERT INTO assignment_steps (id, assignment_id, at, seq, actor_id, action, note)
				SELECT ?1, ?2, ?3, 0, ?4, 'created', NULL WHERE EXISTS (SELECT 1 FROM assignments WHERE id = ?2)`,
			)
			.bind(newId("ast"), id, now, input.assignedBy),
	]);
	const row = await db
		.prepare(
			`SELECT ${COLUMNS} FROM assignments
			WHERE source_kind = ? AND source_owner_id = ? AND source_thread_id = ? AND state = 'open'`,
		)
		.bind(input.source.kind, input.source.ownerId, input.source.threadId)
		.first<AssignmentRow>();
	// The open assignment of a different call can close between the insert and this read. The caller tries again.
	if (!row)
		throw new OperationError("conflict", "The open assignment of the thread closed during the create. Try again.");
	return { row, created: inserted?.meta.changes === 1 && row.id === id };
}

/**
 * The log of an assignment, oldest first. The lines of one batch have the same `at`, and an id is random in its
 * millisecond, so `seq` (the position in the batch) gives the order in the batch.
 */
export async function stepsOf(db: D1Database, assignmentId: string): Promise<StepRow[]> {
	const { results } = await db
		.prepare(
			"SELECT id, assignment_id, at, actor_id, action, note FROM assignment_steps WHERE assignment_id = ? ORDER BY at, seq, id",
		)
		.bind(assignmentId)
		.all<StepRow>();
	return results;
}

/** The links that a report sets. A field that is undefined keeps its value. */
export interface LinkChanges {
	draft?: { draftId: string; mailboxId: string };
	event?: { eventId: string; calendarId: string };
	agenda?: { spaceId: string; itemId: string };
	proposed?: { start: string; end: string };
}

/**
 * Sets the links of an open assignment of this agent and adds the log lines, in one batch. Returns false when the
 * assignment is not open, or the log would have more than `maxSteps` lines.
 */
export async function reportOnAssignment(
	db: D1Database,
	input: { id: string; assigneeId: string; links: LinkChanges; steps: StepInsert[]; maxSteps: number },
): Promise<boolean> {
	const now = new Date().toISOString();
	const changeId = newId("chg");
	const { links } = input;
	const [updated] = await db.batch([
		db
			.prepare(
				`UPDATE assignments SET
					draft_id = COALESCE(?3, draft_id), draft_mailbox_id = COALESCE(?4, draft_mailbox_id),
					event_id = COALESCE(?5, event_id), event_calendar_id = COALESCE(?6, event_calendar_id),
					agenda_space_id = COALESCE(?7, agenda_space_id), agenda_item_id = COALESCE(?8, agenda_item_id),
					proposed_start = COALESCE(?9, proposed_start), proposed_end = COALESCE(?10, proposed_end),
					updated_at = ?11, change_id = ?14
				WHERE id = ?1 AND assignee_id = ?2 AND state = 'open'
					AND (SELECT COUNT(*) FROM assignment_steps WHERE assignment_id = ?1) + ?12 <= ?13`,
			)
			.bind(
				input.id,
				input.assigneeId,
				links.draft?.draftId ?? null,
				links.draft?.mailboxId ?? null,
				links.event?.eventId ?? null,
				links.event?.calendarId ?? null,
				links.agenda?.spaceId ?? null,
				links.agenda?.itemId ?? null,
				links.proposed?.start ?? null,
				links.proposed?.end ?? null,
				now,
				input.steps.length,
				input.maxSteps,
				changeId,
			),
		...input.steps.map((step, seq) => stepStatement(db, input.id, now, changeId, step, seq)),
	]);
	return updated?.meta.changes === 1;
}

/**
 * Ends an open assignment: done or failed by its agent, or canceled by a person. Only one call ends it: a second
 * call returns false. The log line goes in with the change.
 */
export async function endAssignment(
	db: D1Database,
	input: { id: string; state: Exclude<AssignmentState, "open">; actorId: string; note: string | null },
): Promise<boolean> {
	const now = new Date().toISOString();
	const changeId = newId("chg");
	const [updated] = await db.batch([
		db
			.prepare(
				`UPDATE assignments SET state = ?2, result_note = ?3, closed_at = ?4, closed_by = ?5, updated_at = ?4,
					change_id = ?6
				WHERE id = ?1 AND state = 'open'`,
			)
			.bind(input.id, input.state, input.note, now, input.actorId, changeId),
		stepStatement(db, input.id, now, changeId, { actorId: input.actorId, action: input.state, note: input.note }, 0),
	]);
	return updated?.meta.changes === 1;
}

/** The filter of the state of a list. */
export type StateFilter = "open" | "closed" | "all";

const STATE_CONDITION: Record<StateFilter, string> = {
	open: "state = 'open'",
	closed: "state != 'open'",
	all: "1 = 1",
};

/** A page of assignments, the newest first. `after` is the last row of the page before. */
export async function listAssignmentRows(
	db: D1Database,
	input: {
		by: { source: SourceKey } | { assigneeId: string } | { assignedBy: string };
		/** The kinds of threads that the list can have: the products whose read scope the credential holds. */
		kinds: readonly AssignmentSourceKind[];
		state: StateFilter;
		after: { createdAt: string; id: string } | null;
		limit: number;
	},
): Promise<AssignmentRow[]> {
	if (input.kinds.length === 0) return [];
	const where: string[] = [STATE_CONDITION[input.state], `source_kind IN (${input.kinds.map(() => "?").join(", ")})`];
	const params: (string | number)[] = [...input.kinds];
	if ("source" in input.by) {
		where.push("source_kind = ? AND source_owner_id = ? AND source_thread_id = ?");
		params.push(input.by.source.kind, input.by.source.ownerId, input.by.source.threadId);
	} else if ("assigneeId" in input.by) {
		where.push("assignee_id = ?");
		params.push(input.by.assigneeId);
	} else {
		where.push("assigned_by = ?");
		params.push(input.by.assignedBy);
	}
	if (input.after) {
		where.push("(created_at < ? OR (created_at = ? AND id < ?))");
		params.push(input.after.createdAt, input.after.createdAt, input.after.id);
	}
	params.push(input.limit + 1);
	const { results } = await db
		.prepare(
			`SELECT ${COLUMNS} FROM assignments WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`,
		)
		.bind(...params)
		.all<AssignmentRow>();
	return results;
}

/** The open assignments of the threads of one mailbox or one room. A thread has at most one open assignment. */
export async function openRowsOfThreads(
	db: D1Database,
	input: { kind: AssignmentSourceKind; ownerId: string; threadIds: readonly string[] },
): Promise<AssignmentRow[]> {
	if (input.threadIds.length === 0) return [];
	const { results } = await db
		.prepare(
			`SELECT ${COLUMNS} FROM assignments WHERE state = 'open' AND source_kind = ?1 AND source_owner_id = ?2
			AND source_thread_id IN (SELECT value FROM json_each(?3))`,
		)
		.bind(input.kind, input.ownerId, JSON.stringify([...new Set(input.threadIds)]))
		.all<AssignmentRow>();
	return results;
}

/** The open assignments that link one of the drafts, the newest first. */
export async function openRowsOfDrafts(
	db: D1Database,
	input: { draftIds: readonly string[]; kinds: readonly AssignmentSourceKind[] },
): Promise<AssignmentRow[]> {
	if (input.draftIds.length === 0 || input.kinds.length === 0) return [];
	const { results } = await db
		.prepare(
			`SELECT ${COLUMNS} FROM assignments WHERE state = 'open' AND draft_id IN (SELECT value FROM json_each(?1))
			AND source_kind IN (SELECT value FROM json_each(?2)) ORDER BY created_at DESC, id DESC`,
		)
		.bind(JSON.stringify([...new Set(input.draftIds)]), JSON.stringify([...input.kinds]))
		.all<AssignmentRow>();
	return results;
}

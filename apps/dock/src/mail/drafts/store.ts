import type {
	ApprovalAction,
	DraftApprover,
	DraftHold,
	DraftLogAction,
	DraftRecipients,
	DraftStatus,
	MailDraftPayload,
	MailDraftWebhookEvent,
} from "@asterra/contracts";
import { MAIL_LIMITS } from "@asterra/contracts";

/**
 * The pending drafts of a mailbox. A sender sent mail that must wait for the approval of a person: the
 * outbound policy of an agent refused a recipient, or the approval rule of the mailbox applies to the sender
 * (`approval-rule.ts`). The table `drafts` holds one row for each draft, and the row stays
 * after the decision. The table `draft_events` holds one row for each state change. It is the log of the
 * draft. It is also the outbox: it copies the change to the directory and puts the webhook event on the queue.
 * The body and the attachments of a draft that waits are one JSON object in R2 (`draftBodyKey`).
 */

/** The migration of the mailbox for the pending drafts. `mail/mailbox.ts` appends it to its list. */
export const DRAFTS_MIGRATION: string[] = [
	`CREATE TABLE drafts (
		id TEXT PRIMARY KEY,
		mailbox_id TEXT NOT NULL,
		status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'canceled')),
		agent_id TEXT NOT NULL,
		agent_json TEXT NOT NULL,
		body_key TEXT NOT NULL,
		to_json TEXT NOT NULL,
		cc_json TEXT NOT NULL,
		bcc_json TEXT NOT NULL,
		subject TEXT NOT NULL,
		snippet TEXT NOT NULL,
		attachments_json TEXT NOT NULL,
		reply_to_message_id TEXT,
		blocked_json TEXT NOT NULL,
		idempotency_key TEXT,
		client_key TEXT,
		request_hash TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL,
		decided_at INTEGER,
		decided_by_json TEXT,
		approval_action TEXT,
		reason TEXT,
		edited INTEGER NOT NULL DEFAULT 0,
		message_id TEXT
	) WITHOUT ROWID`,
	"CREATE INDEX drafts_waiting ON drafts (expires_at) WHERE status = 'pending'",
	"CREATE INDEX drafts_key ON drafts (idempotency_key) WHERE idempotency_key IS NOT NULL",
	`CREATE TABLE draft_events (
		seq INTEGER PRIMARY KEY,
		id TEXT NOT NULL UNIQUE,
		draft_id TEXT NOT NULL,
		action TEXT NOT NULL,
		actor_json TEXT NOT NULL,
		at INTEGER NOT NULL,
		recipients_json TEXT NOT NULL,
		reason TEXT,
		payload_json TEXT,
		done INTEGER NOT NULL DEFAULT 0,
		attempts INTEGER NOT NULL DEFAULT 0,
		next_attempt_at INTEGER NOT NULL
	)`,
	"CREATE INDEX draft_events_draft ON draft_events (draft_id, seq)",
	"CREATE INDEX draft_events_due ON draft_events (next_attempt_at) WHERE done = 0",
	// The approval of a sent message that was a pending draft: who approved it, when, how, and if with changes.
	"ALTER TABLE messages ADD COLUMN approval_json TEXT",
];

/**
 * The migration of the mailbox for the approval rule: why a draft waits, and the recipients that the sender
 * cannot mail with no approval. A draft from before the rule waits for the outbound policy.
 */
export const DRAFT_HOLD_MIGRATION: string[] = [
	"ALTER TABLE drafts ADD COLUMN held_by TEXT NOT NULL DEFAULT 'policy'",
	"ALTER TABLE drafts ADD COLUMN unapproved_json TEXT NOT NULL DEFAULT '[]'",
];

/** The refusal text for a sender that has the most drafts that can wait. */
export const TOO_MANY_DRAFTS_TEXT = `${MAIL_LIMITS.pendingDraftsPerAgent} of your messages wait for an approval. Cancel one with mail.cancel_pending_draft, or wait for a decision.`;

/** The R2 key of the body and the attachments of a draft that waits. */
export function draftBodyKey(mailboxId: string, draftId: string): string {
	return `mail/drafts/${mailboxId}/${draftId}.json`;
}

/** The content of a draft in R2: what the agent gave to `mail.send`. */
export interface DraftBody {
	/**
	 * The alias that the message comes from (`from_address` of `mail.send`). Absent for the primary address,
	 * and in a draft from before the field.
	 */
	from_address?: string;
	text: string;
	html: string | null;
	attachments: { filename: string; mime_type: string; content_base64: string }[];
}

/**
 * The sender that wrote a draft, with the name at that time: an agent or a service account (`agent`), or a
 * person whose mail needs an approval in the mailbox (`human`).
 */
export interface DraftAgent {
	principal_id: string;
	kind: "human" | "agent";
	display_name: string;
}

/** Who changed the state of a draft. `system` is Asterra, for an expiry. */
export interface DraftActor {
	principal_id: string | null;
	kind: "human" | "agent" | "system";
	display_name: string;
}

/** The approval that a sent message keeps. */
export interface ApprovalRecord {
	by: DraftApprover;
	at: number;
	action: ApprovalAction;
	edited: boolean;
}

/** The approval of a message, or null when the column is empty or not valid JSON. */
export function approvalOf(json: string | null): ApprovalRecord | null {
	if (!json) return null;
	try {
		const value = JSON.parse(json) as Partial<ApprovalRecord>;
		if (typeof value.by?.principal_id !== "string" || typeof value.at !== "number" || !value.action) return null;
		return {
			by: { principal_id: value.by.principal_id, display_name: value.by.display_name ?? "" },
			at: value.at,
			action: value.action,
			edited: value.edited === true,
		};
	} catch {
		return null;
	}
}

export interface DraftAttachmentMeta {
	index: number;
	filename: string;
	mime_type: string;
	size: number;
}

export interface DraftRecord {
	id: string;
	mailboxId: string;
	status: DraftStatus;
	agent: DraftAgent;
	bodyKey: string;
	to: string[];
	cc: string[];
	bcc: string[];
	subject: string;
	snippet: string;
	attachments: DraftAttachmentMeta[];
	replyToMessageId: string | null;
	/** The addresses that the outbound policy of the agent refused, in lowercase. */
	blocked: string[];
	/** Why the draft waits. It decides who can approve it (`directory.ts`). */
	heldBy: DraftHold;
	/** The recipients that the approval rule of the mailbox did not let the sender mail, in lowercase. */
	unapproved: string[];
	/** The idempotency key as the sender gave it. */
	clientKey: string | null;
	createdAt: number;
	expiresAt: number;
	decidedAt: number | null;
	decidedBy: DraftApprover | null;
	approvalAction: ApprovalAction | null;
	reason: string | null;
	edited: boolean;
	messageId: string | null;
}

export interface DraftEventRecord {
	id: string;
	draftId: string;
	action: DraftLogAction;
	actor: DraftActor;
	at: number;
	recipients: DraftRecipients;
	reason: string | null;
}

/** What `holdDraft` stores. The Worker checked the message, and wrote its content to R2 at `bodyKey`. */
export interface HoldDraftInput {
	id: string;
	mailboxId: string;
	agent: DraftAgent;
	bodyKey: string;
	to: string[];
	cc: string[];
	bcc: string[];
	subject: string;
	snippet: string;
	attachments: DraftAttachmentMeta[];
	replyToMessageId: string | null;
	blocked: string[];
	heldBy: DraftHold;
	unapproved: string[];
	/** The key of the mailbox for the request: the key of the sender, with its id in a shared mailbox. */
	idempotencyKey: string | null;
	clientKey: string | null;
	requestHash: string;
	expiresAt: number;
}

type Row = Record<string, SqlStorageValue>;

interface DraftRow extends Row {
	id: string;
	mailbox_id: string;
	status: string;
	agent_json: string;
	body_key: string;
	to_json: string;
	cc_json: string;
	bcc_json: string;
	subject: string;
	snippet: string;
	attachments_json: string;
	reply_to_message_id: string | null;
	blocked_json: string;
	held_by: string;
	unapproved_json: string;
	client_key: string | null;
	request_hash: string;
	created_at: number;
	expires_at: number;
	decided_at: number | null;
	decided_by_json: string | null;
	approval_action: string | null;
	reason: string | null;
	edited: number;
	message_id: string | null;
}

const DRAFT_COLUMNS = `id, mailbox_id, status, agent_json, body_key, to_json, cc_json, bcc_json, subject, snippet,
	attachments_json, reply_to_message_id, blocked_json, held_by, unapproved_json, client_key, request_hash, created_at,
	expires_at, decided_at, decided_by_json, approval_action, reason, edited, message_id`;

function toDraft(row: DraftRow): DraftRecord {
	return {
		id: row.id,
		mailboxId: row.mailbox_id,
		status: row.status as DraftStatus,
		agent: JSON.parse(row.agent_json) as DraftAgent,
		bodyKey: row.body_key,
		to: JSON.parse(row.to_json) as string[],
		cc: JSON.parse(row.cc_json) as string[],
		bcc: JSON.parse(row.bcc_json) as string[],
		subject: row.subject,
		snippet: row.snippet,
		attachments: JSON.parse(row.attachments_json) as DraftAttachmentMeta[],
		replyToMessageId: row.reply_to_message_id,
		blocked: JSON.parse(row.blocked_json) as string[],
		heldBy: row.held_by === "mailbox" ? "mailbox" : "policy",
		unapproved: JSON.parse(row.unapproved_json) as string[],
		clientKey: row.client_key,
		createdAt: row.created_at,
		expiresAt: row.expires_at,
		decidedAt: row.decided_at,
		decidedBy: row.decided_by_json ? (JSON.parse(row.decided_by_json) as DraftApprover) : null,
		approvalAction: row.approval_action as ApprovalAction | null,
		reason: row.reason,
		edited: row.edited === 1,
		messageId: row.message_id,
	};
}

export function draftById(sql: SqlStorage, id: string): DraftRecord | null {
	const row = sql.exec<DraftRow>(`SELECT ${DRAFT_COLUMNS} FROM drafts WHERE id = ?`, id).toArray()[0];
	return row ? toDraft(row) : null;
}

/** The drafts of the ids, the newest first. An id that the mailbox does not have gives no record. */
export function draftsByIds(sql: SqlStorage, ids: readonly string[]): DraftRecord[] {
	if (ids.length === 0) return [];
	return sql
		.exec<DraftRow>(
			`SELECT ${DRAFT_COLUMNS} FROM drafts WHERE id IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC, id`,
			JSON.stringify([...new Set(ids)]),
		)
		.toArray()
		.map(toDraft);
}

/**
 * The draft of an idempotency key: a draft that waits, or a draft that got its decision at or after `since`.
 * A draft owns its key while it waits, and then for the life of a key after its decision. So a retry never
 * makes a second draft, and never sends a message that a person already decided.
 */
export function draftByKey(
	sql: SqlStorage,
	key: string,
	since: number,
): { draft: DraftRecord; requestHash: string } | null {
	const row = sql
		.exec<DraftRow>(
			`SELECT ${DRAFT_COLUMNS} FROM drafts WHERE idempotency_key = ?
				AND (status = 'pending' OR COALESCE(decided_at, created_at) >= ?)
			ORDER BY created_at DESC LIMIT 1`,
			key,
			since,
		)
		.toArray()[0];
	return row ? { draft: toDraft(row), requestHash: row.request_hash } : null;
}

export function insertDraft(sql: SqlStorage, input: HoldDraftInput, now: number): void {
	sql.exec(
		`INSERT INTO drafts (id, mailbox_id, status, agent_id, agent_json, body_key, to_json, cc_json, bcc_json, subject,
			snippet, attachments_json, reply_to_message_id, blocked_json, held_by, unapproved_json, idempotency_key,
			client_key, request_hash, created_at, expires_at)
		VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		input.id,
		input.mailboxId,
		input.agent.principal_id,
		JSON.stringify(input.agent),
		input.bodyKey,
		JSON.stringify(input.to),
		JSON.stringify(input.cc),
		JSON.stringify(input.bcc),
		input.subject,
		input.snippet,
		JSON.stringify(input.attachments),
		input.replyToMessageId,
		JSON.stringify(input.blocked),
		input.heldBy,
		JSON.stringify(input.unapproved),
		input.idempotencyKey,
		input.clientKey,
		input.requestHash,
		now,
		input.expiresAt,
	);
}

/** The end of a draft: the new state and the facts of the decision. */
export interface DraftEnd {
	status: Exclude<DraftStatus, "pending">;
	at: number;
	by: DraftApprover | null;
	approvalAction?: ApprovalAction;
	reason?: string | null;
	edited?: boolean;
	messageId?: string;
	/** The recipients and the subject of the sent message, after an approval. */
	final?: { to: string[]; cc: string[]; bcc: string[]; subject: string };
}

/** Writes the end of a draft that waits. False when the draft does not wait: nothing changed. */
export function endDraft(sql: SqlStorage, id: string, end: DraftEnd): boolean {
	const changed = sql.exec(
		`UPDATE drafts SET status = ?, decided_at = ?, decided_by_json = ?, approval_action = ?, reason = ?, edited = ?,
			message_id = ?, to_json = COALESCE(?, to_json), cc_json = COALESCE(?, cc_json),
			bcc_json = COALESCE(?, bcc_json), subject = COALESCE(?, subject)
		WHERE id = ? AND status = 'pending'`,
		end.status,
		end.at,
		end.by ? JSON.stringify(end.by) : null,
		end.approvalAction ?? null,
		end.reason ?? null,
		end.edited ? 1 : 0,
		end.messageId ?? null,
		end.final ? JSON.stringify(end.final.to) : null,
		end.final ? JSON.stringify(end.final.cc) : null,
		end.final ? JSON.stringify(end.final.bcc) : null,
		end.final?.subject ?? null,
		id,
	);
	return changed.rowsWritten > 0;
}

/** The webhook event of a state change. An edit has none: the event of the approval tells about it. */
const WEBHOOK_EVENT: Record<DraftLogAction, MailDraftWebhookEvent | null> = {
	created: "mail.draft.pending",
	approved: "mail.draft.approved",
	edited: null,
	rejected: "mail.draft.rejected",
	expired: "mail.draft.expired",
	canceled: "mail.draft.canceled",
};

export function webhookEventOf(action: DraftLogAction): MailDraftWebhookEvent | null {
	return WEBHOOK_EVENT[action];
}

/** The `data` of the webhook event of a draft, from the state of the draft now. */
function payloadOf(draft: DraftRecord): MailDraftPayload {
	return {
		draft_id: draft.id,
		mailbox_id: draft.mailboxId,
		agent_id: draft.agent.principal_id,
		decision: draft.status,
		approval_action: draft.approvalAction,
		approver: draft.decidedBy,
		decided_at: draft.decidedAt === null ? null : new Date(draft.decidedAt).toISOString(),
		reason: draft.reason,
		edited: draft.edited,
		recipients: { to: draft.to, cc: draft.cc, bcc: draft.bcc },
		subject: draft.subject,
		message_id: draft.messageId,
		idempotency_key: draft.clientKey,
		untrusted: true,
	};
}

/**
 * Records one state change of a draft, in the transaction of the change. The row keeps the recipients and
 * the webhook payload of that time, so a late delivery tells the state of that time.
 */
export function recordDraftEvent(
	sql: SqlStorage,
	event: { id: string; draft: DraftRecord; action: DraftLogAction; actor: DraftActor; at: number },
): void {
	const { draft } = event;
	const recipients: DraftRecipients = { to: draft.to, cc: draft.cc, bcc: draft.bcc };
	sql.exec(
		`INSERT INTO draft_events (id, draft_id, action, actor_json, at, recipients_json, reason, payload_json, next_attempt_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		event.id,
		draft.id,
		event.action,
		JSON.stringify(event.actor),
		event.at,
		JSON.stringify(recipients),
		event.action === "rejected" || event.action === "expired" ? draft.reason : null,
		webhookEventOf(event.action) === null ? null : JSON.stringify(payloadOf(draft)),
		event.at,
	);
}

interface EventRow extends Row {
	seq: number;
	id: string;
	draft_id: string;
	action: string;
	actor_json: string;
	at: number;
	recipients_json: string;
	reason: string | null;
}

function toEvent(row: EventRow): DraftEventRecord {
	return {
		id: row.id,
		draftId: row.draft_id,
		action: row.action as DraftLogAction,
		actor: JSON.parse(row.actor_json) as DraftActor,
		at: row.at,
		recipients: JSON.parse(row.recipients_json) as DraftRecipients,
		reason: row.reason,
	};
}

const EVENT_COLUMNS = "seq, id, draft_id, action, actor_json, at, recipients_json, reason";

/** The log of one draft, the oldest entry first. */
export function draftHistory(sql: SqlStorage, draftId: string): DraftEventRecord[] {
	return sql
		.exec<EventRow>(`SELECT ${EVENT_COLUMNS} FROM draft_events WHERE draft_id = ? ORDER BY seq`, draftId)
		.toArray()
		.map(toEvent);
}

/** A state change that the outbox did not send yet, with what the directory needs about its draft. */
export interface DueDraftEvent extends DraftEventRecord {
	seq: number;
	attempts: number;
	mailboxId: string;
	agentId: string;
	heldBy: DraftHold;
	status: DraftStatus;
	createdAt: number;
	expiresAt: number;
}

export function dueDraftEvents(sql: SqlStorage, now: number, limit: number): DueDraftEvent[] {
	return sql
		.exec<
			EventRow & {
				attempts: number;
				mailbox_id: string;
				agent_id: string;
				held_by: string;
				status: string;
				created_at: number;
				expires_at: number;
			}
		>(
			`SELECT e.seq, e.id, e.draft_id, e.action, e.actor_json, e.at, e.recipients_json, e.reason, e.attempts,
				d.mailbox_id, d.agent_id, d.held_by, d.status, d.created_at, d.expires_at
			FROM draft_events e JOIN drafts d ON d.id = e.draft_id
			WHERE e.done = 0 AND e.next_attempt_at <= ? ORDER BY e.seq LIMIT ?`,
			now,
			limit,
		)
		.toArray()
		.map((row) => ({
			...toEvent(row),
			seq: row.seq,
			attempts: row.attempts,
			mailboxId: row.mailbox_id,
			agentId: row.agent_id,
			heldBy: row.held_by === "mailbox" ? ("mailbox" as const) : ("policy" as const),
			status: row.status as DraftStatus,
			createdAt: row.created_at,
			expiresAt: row.expires_at,
		}));
}

/** The webhook payload of a state change, or null for an id that the mailbox does not have. */
export function draftEventPayload(sql: SqlStorage, eventId: string): MailDraftPayload | null {
	const row = sql
		.exec<{ payload_json: string | null }>("SELECT payload_json FROM draft_events WHERE id = ?", eventId)
		.toArray()[0];
	return row?.payload_json ? (JSON.parse(row.payload_json) as MailDraftPayload) : null;
}

/** The time of the next work of the pending drafts: an expiry, or a state change that the outbox must send. */
export function nextDraftWorkAt(sql: SqlStorage): number | null {
	return (
		sql
			.exec<{ at: number | null }>(
				`SELECT MIN(at) AS at FROM (SELECT MIN(expires_at) AS at FROM drafts WHERE status = 'pending'
				UNION ALL SELECT MIN(next_attempt_at) FROM draft_events WHERE done = 0)`,
			)
			.toArray()[0]?.at ?? null
	);
}

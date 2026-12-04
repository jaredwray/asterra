import { type DraftApprover, type DraftLogAction, type DraftRecipients, MAIL_LIMITS } from "@asterra/contracts";
import {
	type AuthContext,
	getPrincipal,
	isAdmin,
	isTeamMailboxId,
	type PrincipalRecord,
} from "../../identity/index.ts";

// The directory side of the pending drafts: who can decide a draft, the index that tells which mailbox holds
// a draft (`mail_drafts`), and the draft log (`mail_draft_log`). The mailbox object that holds a draft writes
// the two tables from its outbox (`MailboxDO.sendDraftEvents`). This module only reads them.

/**
 * True when the caller can decide a draft of this agent in this mailbox. A person only: an agent never
 * decides a draft, also not its own.
 *
 * - The sponsor of the agent decides.
 * - Only an owner or an admin manages a service account, so each owner and admin decides its drafts.
 * - For a draft in a team mailbox, each owner and admin of the organization also decides. A team mailbox has
 *   no owners of its own.
 */
export function canDecideDraft(caller: AuthContext, agent: PrincipalRecord, mailboxId: string): boolean {
	if (caller.kind !== "human" || caller.principal.kind !== "human" || agent.kind !== "agent") return false;
	if (isTeamMailboxId(mailboxId) && isAdmin(caller)) return true;
	return agent.service ? isAdmin(caller) : agent.sponsor_id === caller.principal.id;
}

/**
 * The people who can decide a draft of this agent in this mailbox now, by the rule of `canDecideDraft`: the
 * sponsor first, then the owners and the admins. A person who is archived cannot decide. At most
 * `MAIL_LIMITS.draftApprovers` people.
 */
export async function approversOf(db: D1Database, agent: PrincipalRecord, mailboxId: string): Promise<DraftApprover[]> {
	const approvers = new Map<string, DraftApprover>();
	if (!agent.service && agent.sponsor_id !== null) {
		const sponsor = await getPrincipal(db, agent.sponsor_id);
		if (sponsor?.kind === "human" && sponsor.archived_at === null) {
			approvers.set(sponsor.id, { principal_id: sponsor.id, display_name: sponsor.display_name });
		}
	}
	if (agent.service || isTeamMailboxId(mailboxId)) {
		const { results } = await db
			.prepare(
				`SELECT id, display_name FROM principals
				WHERE kind = 'human' AND org_role IN ('owner', 'admin') AND archived_at IS NULL AND deleted_at IS NULL
				ORDER BY (org_role = 'owner') DESC, created_at, id LIMIT ?`,
			)
			.bind(MAIL_LIMITS.draftApprovers)
			.all<{ id: string; display_name: string }>();
		for (const row of results) {
			if (!approvers.has(row.id)) approvers.set(row.id, { principal_id: row.id, display_name: row.display_name });
		}
	}
	return [...approvers.values()].slice(0, MAIL_LIMITS.draftApprovers);
}

/** One row of the index: where a draft is. */
export interface DraftIndexRow {
	id: string;
	mailbox_id: string;
	agent_id: string;
	status: string;
}

export function draftIndexRow(db: D1Database, draftId: string): Promise<DraftIndexRow | null> {
	return db
		.prepare("SELECT id, mailbox_id, agent_id, status FROM mail_drafts WHERE id = ?")
		.bind(draftId)
		.first<DraftIndexRow>();
}

/** The drafts of an agent that wait, the newest first. */
export async function waitingDraftsOfAgent(db: D1Database, agentId: string): Promise<DraftIndexRow[]> {
	const { results } = await db
		.prepare(
			`SELECT id, mailbox_id, agent_id, status FROM mail_drafts WHERE agent_id = ? AND status = 'pending'
			ORDER BY created_at DESC, id LIMIT ?`,
		)
		.bind(agentId, MAIL_LIMITS.pendingDraftList)
		.all<DraftIndexRow>();
	return results;
}

export async function countWaitingDraftsOfAgent(db: D1Database, agentId: string): Promise<number> {
	const n = await db
		.prepare("SELECT COUNT(*) AS n FROM mail_drafts WHERE agent_id = ? AND status = 'pending'")
		.bind(agentId)
		.first<number>("n");
	return n ?? 0;
}

/** The drafts that an agent made at or after `since`, in each state. The index `mail_drafts_agent` serves it. */
export async function countDraftsOfAgentSince(db: D1Database, agentId: string, since: number): Promise<number> {
	const n = await db
		.prepare(
			`SELECT COUNT(*) AS n FROM mail_drafts
			WHERE agent_id = ? AND status IN ('pending', 'approved', 'rejected', 'canceled') AND created_at >= ?`,
		)
		.bind(agentId, since)
		.first<number>("n");
	return n ?? 0;
}

/** The condition of a draft `d` of an agent `a` that the person `?1` can decide. `?2` is 1 for an owner or an admin. */
const DECIDABLE = `d.status = 'pending' AND a.kind = 'agent' AND a.deleted_at IS NULL AND (
	(a.service = 0 AND a.sponsor_id = ?1)
	OR (?2 = 1 AND (a.service = 1 OR d.mailbox_id IN (SELECT id FROM team_mailboxes))))`;

/** The drafts that a person can decide now, by the rule of `canDecideDraft`, the newest first. */
export async function waitingDraftsFor(
	db: D1Database,
	person: { id: string; admin: boolean },
): Promise<DraftIndexRow[]> {
	const { results } = await db
		.prepare(
			`SELECT d.id, d.mailbox_id, d.agent_id, d.status FROM mail_drafts d JOIN principals a ON a.id = d.agent_id
			WHERE ${DECIDABLE} ORDER BY d.created_at DESC, d.id LIMIT ?3`,
		)
		.bind(person.id, person.admin ? 1 : 0, MAIL_LIMITS.pendingDraftList)
		.all<DraftIndexRow>();
	return results;
}

/**
 * The drafts of the ids that still wait for a decision that this person can give. The activity list of Chat
 * drops the item of each other draft.
 */
export async function liveDraftApprovalIds(
	db: D1Database,
	ids: readonly string[],
	person: { id: string; admin: boolean },
): Promise<Set<string>> {
	if (ids.length === 0) return new Set();
	const { results } = await db
		.prepare(
			`SELECT d.id FROM mail_drafts d JOIN json_each(?3) wanted ON wanted.value = d.id
			JOIN principals a ON a.id = d.agent_id WHERE ${DECIDABLE} AND d.expires_at > ?4`,
		)
		// A draft after its time waits for nobody, also when the alarm of the mailbox is late.
		.bind(person.id, person.admin ? 1 : 0, JSON.stringify([...new Set(ids)]), Date.now())
		.all<{ id: string }>();
	return new Set(results.map((row) => row.id));
}

export interface DraftLogRow {
	id: string;
	draft_id: string;
	mailbox_id: string;
	agent_id: string;
	action: DraftLogAction;
	actor_id: string | null;
	actor_kind: "human" | "agent" | "system";
	actor_name: string;
	at: number;
	recipients_json: string;
	reason: string | null;
}

/** One page of the draft log, the newest entry first. `after` is the last entry of the page before. */
export async function listDraftLog(
	db: D1Database,
	filter: { draftId?: string | undefined; agentId?: string | undefined; mailboxId?: string | undefined },
	after: { at: number; id: string } | null,
	limit: number,
): Promise<DraftLogRow[]> {
	const { results } = await db
		.prepare(
			`SELECT id, draft_id, mailbox_id, agent_id, action, actor_id, actor_kind, actor_name, at, recipients_json, reason
			FROM mail_draft_log
			WHERE (?1 IS NULL OR draft_id = ?1) AND (?2 IS NULL OR agent_id = ?2) AND (?3 IS NULL OR mailbox_id = ?3)
				AND (?4 IS NULL OR at < ?4 OR (at = ?4 AND id < ?5))
			ORDER BY at DESC, id DESC LIMIT ?6`,
		)
		.bind(
			filter.draftId ?? null,
			filter.agentId ?? null,
			filter.mailboxId ?? null,
			after?.at ?? null,
			after?.id ?? null,
			limit,
		)
		.all<DraftLogRow>();
	return results;
}

export function recipientsOfLog(row: DraftLogRow): DraftRecipients {
	return JSON.parse(row.recipients_json) as DraftRecipients;
}

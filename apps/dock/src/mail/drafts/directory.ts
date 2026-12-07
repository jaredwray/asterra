import {
	type DraftApprover,
	type DraftHold,
	type DraftLogAction,
	type DraftRecipients,
	MAIL_LIMITS,
} from "@asterra/contracts";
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
 * The condition of a member `m` of a team mailbox who decides the drafts that the approval rule of that
 * mailbox holds: the member can send from the mailbox, and needs no approval there.
 */
const MEMBER_DECIDES = `m.approval = 0 AND EXISTS (
	SELECT 1 FROM json_each(CASE WHEN json_valid(m.scopes) THEN m.scopes ELSE '[]' END) WHERE value = 'mail.send')`;

/**
 * The condition that the person `person` is not a member of the team mailbox `mailbox` who needs an approval
 * there. The sponsor of an agent decides the drafts of the agent that the rule of a team mailbox holds, but not
 * when the same rule applies to the sponsor: the sponsor would then send mail that the rule holds.
 */
function noRuleFor(mailbox: string, person: string): string {
	return `NOT EXISTS (SELECT 1 FROM team_mailbox_members r
		WHERE r.mailbox_id = ${mailbox} AND r.principal_id = ${person} AND r.approval = 1)`;
}

/** True when the approval rule of the team mailbox does not apply to this person. */
async function hasNoRule(db: D1Database, mailboxId: string, personId: string): Promise<boolean> {
	const row = await db
		.prepare(`SELECT ${noRuleFor("?1", "?2")} AS free`)
		.bind(mailboxId, personId)
		.first<number>("free");
	return row === 1;
}

/** True when this person is a member of the team mailbox who decides the drafts of its approval rule. */
async function memberDecides(db: D1Database, mailboxId: string, personId: string): Promise<boolean> {
	const row = await db
		.prepare(
			`SELECT 1 AS found FROM team_mailbox_members m
			WHERE m.mailbox_id = ?1 AND m.principal_id = ?2 AND ${MEMBER_DECIDES}`,
		)
		.bind(mailboxId, personId)
		.first();
	return row !== null;
}

/**
 * True when the caller can decide a draft of this sender in this mailbox. A person only: an agent never
 * decides a draft. Nobody decides the own draft. `heldBy` tells why the draft waits.
 *
 * `policy`: the outbound policy of the agent refused a recipient.
 * - The sponsor of the agent decides.
 * - Only an owner or an admin manages a service account, so each owner and admin decides its drafts.
 * - For a draft in a team mailbox, each owner and admin of the organization also decides. A team mailbox has
 *   no owners of its own.
 *
 * `mailbox`: the approval rule of the mailbox applies to the sender. The people of the mailbox decide. Each of
 * them can send the same mail from the mailbox, so the decision also replaces the outbound policy.
 * - The own mailbox of an agent: the people who manage the agent. They are its sponsor, each owner and each
 *   admin. For a service account, they are each owner and each admin.
 * - The mailbox of a person: that person.
 * - A team mailbox: each person of the mailbox who can send from it with no approval, each owner and admin,
 *   and the sponsor of an agent. A sponsor who needs an approval in that mailbox does not decide.
 */
export async function canDecideDraft(
	db: D1Database,
	caller: AuthContext,
	sender: PrincipalRecord,
	mailboxId: string,
	heldBy: DraftHold,
): Promise<boolean> {
	if (caller.kind !== "human" || caller.principal.kind !== "human" || caller.principal.id === sender.id) return false;
	const admin = isAdmin(caller);
	const team = isTeamMailboxId(mailboxId);
	const agent = sender.kind === "agent";
	const sponsor = agent && !sender.service && sender.sponsor_id === caller.principal.id;
	if (heldBy === "policy") return agent && ((team && admin) || (sender.service ? admin : sponsor));
	if (mailboxId === sender.id) return agent && (admin || sponsor);
	if (!team) return mailboxId === caller.principal.id;
	if (admin || (await memberDecides(db, mailboxId, caller.principal.id))) return true;
	return sponsor && (await hasNoRule(db, mailboxId, caller.principal.id));
}

/**
 * The people who can decide a draft of this sender in this mailbox now, by the rule of `canDecideDraft`: the
 * sponsor first, then the people of the mailbox, then the owners and the admins. A person who is archived
 * cannot decide. At most `MAIL_LIMITS.draftApprovers` people.
 */
export async function approversOf(
	db: D1Database,
	sender: PrincipalRecord,
	mailboxId: string,
	heldBy: DraftHold,
): Promise<DraftApprover[]> {
	const approvers = new Map<string, DraftApprover>();
	const add = (rows: readonly { id: string; display_name: string }[]) => {
		for (const row of rows) {
			if (row.id !== sender.id && !approvers.has(row.id)) {
				approvers.set(row.id, { principal_id: row.id, display_name: row.display_name });
			}
		}
	};
	const person = async (id: string) => {
		const record = await getPrincipal(db, id);
		if (record?.kind === "human" && record.archived_at === null) add([record]);
	};
	const team = isTeamMailboxId(mailboxId);
	const agent = sender.kind === "agent";
	const own = mailboxId === sender.id;
	const byMailbox = heldBy === "mailbox";
	// The sponsor decides for the outbound policy, and for the rule of the own mailbox and of a team mailbox.
	// In a team mailbox, a sponsor who needs an approval there does not decide for its rule.
	if (agent && !sender.service && sender.sponsor_id !== null && (!byMailbox || own || team)) {
		if (!byMailbox || !team || (await hasNoRule(db, mailboxId, sender.sponsor_id))) await person(sender.sponsor_id);
	}
	if (byMailbox && !own && !team) await person(mailboxId);
	if (byMailbox && team) {
		const { results } = await db
			.prepare(
				`SELECT p.id, p.display_name FROM team_mailbox_members m
				JOIN principals p ON p.id = m.principal_id AND p.kind = 'human' AND p.archived_at IS NULL
					AND p.deleted_at IS NULL
				WHERE m.mailbox_id = ?1 AND ${MEMBER_DECIDES} ORDER BY m.created_at, p.id LIMIT ?2`,
			)
			.bind(mailboxId, MAIL_LIMITS.draftApprovers)
			.all<{ id: string; display_name: string }>();
		add(results);
	}
	const admins = byMailbox ? agent && own : agent && sender.service;
	if (admins || (team && (byMailbox || agent))) {
		const { results } = await db
			.prepare(
				`SELECT id, display_name FROM principals
				WHERE kind = 'human' AND org_role IN ('owner', 'admin') AND archived_at IS NULL AND deleted_at IS NULL
				ORDER BY (org_role = 'owner') DESC, created_at, id LIMIT ?`,
			)
			.bind(MAIL_LIMITS.draftApprovers)
			.all<{ id: string; display_name: string }>();
		add(results);
	}
	return [...approvers.values()].slice(0, MAIL_LIMITS.draftApprovers);
}

/** One row of the index: where a draft is. */
export interface DraftIndexRow {
	id: string;
	mailbox_id: string;
	agent_id: string;
	status: string;
	held_by: DraftHold;
}

export function draftIndexRow(db: D1Database, draftId: string): Promise<DraftIndexRow | null> {
	return db
		.prepare("SELECT id, mailbox_id, agent_id, status, held_by FROM mail_drafts WHERE id = ?")
		.bind(draftId)
		.first<DraftIndexRow>();
}

/** The drafts that a sender wrote and that wait, the newest first. */
export async function waitingDraftsOfAgent(db: D1Database, agentId: string): Promise<DraftIndexRow[]> {
	const { results } = await db
		.prepare(
			`SELECT id, mailbox_id, agent_id, status, held_by FROM mail_drafts WHERE agent_id = ? AND status = 'pending'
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

/**
 * The condition of a draft `d` of a sender `a` that the person `?1` can decide, by the rule of
 * `canDecideDraft`. `?2` is 1 for an owner or an admin.
 */
const SPONSORS = "a.kind = 'agent' AND a.service = 0 AND a.sponsor_id = ?1";
const IN_TEAM = "d.mailbox_id IN (SELECT id FROM team_mailboxes)";
const DECIDABLE = `d.status = 'pending' AND a.deleted_at IS NULL AND d.agent_id <> ?1 AND (
	(d.held_by = 'policy' AND a.kind = 'agent' AND ((${SPONSORS}) OR (?2 = 1 AND (a.service = 1 OR ${IN_TEAM}))))
	OR (d.held_by = 'mailbox' AND (
		(d.mailbox_id = d.agent_id AND a.kind = 'agent' AND (?2 = 1 OR (${SPONSORS})))
		OR d.mailbox_id = ?1
		OR (${IN_TEAM} AND (?2 = 1 OR ((${SPONSORS}) AND ${noRuleFor("d.mailbox_id", "?1")}) OR EXISTS (
			SELECT 1 FROM team_mailbox_members m
			WHERE m.mailbox_id = d.mailbox_id AND m.principal_id = ?1 AND ${MEMBER_DECIDES})))
	)))`;

/** The drafts that a person can decide now, by the rule of `canDecideDraft`, the newest first. */
export async function waitingDraftsFor(
	db: D1Database,
	person: { id: string; admin: boolean },
): Promise<DraftIndexRow[]> {
	const { results } = await db
		.prepare(
			`SELECT d.id, d.mailbox_id, d.agent_id, d.status, d.held_by FROM mail_drafts d JOIN principals a ON a.id = d.agent_id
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

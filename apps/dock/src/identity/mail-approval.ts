import { MAIL_APPROVAL_LIMITS } from "@asterra/contracts";
import { type PrincipalRecord, parseStringList, type SenderApprovalRecord, storedSenderApproval } from "./store.ts";
import { isTeamMailboxId } from "./team-mailboxes.ts";

// The approval rule of a mailbox (migration 0058). The rule is for one sender in one mailbox: an agent or a
// service account in its own mailbox (the row of the principal), a delegate in the mailbox of a person (the
// row of the grant), or a member of a team mailbox (the row of the membership). The mail module applies the
// rule in `mail.send`. Only a person changes a rule, and never the sender of that rule.

export type { SenderApprovalRecord };

/** The rule of a sender with no rule: a person in the own mailbox. */
export const NO_APPROVAL: SenderApprovalRecord = { requires_approval: false, approved_recipients: [] };

/** Where the rule of a sender in a mailbox lives: the table, and the condition of its row with `?1` and `?2`. */
function ruleRow(mailboxId: string, senderId: string): { table: string; where: string; flag: string } {
	if (mailboxId === senderId)
		return { table: "principals", where: "id = ?1 AND ?2 = ?1 AND kind = 'agent'", flag: "mail_approval" };
	if (isTeamMailboxId(mailboxId)) {
		return { table: "team_mailbox_members", where: "mailbox_id = ?1 AND principal_id = ?2", flag: "approval" };
	}
	return { table: "mailbox_delegates", where: "mailbox_id = ?1 AND principal_id = ?2", flag: "approval" };
}

/**
 * The rule of a sender in a mailbox now. Null when the sender has no row there: it is not a member or a
 * delegate, or the mailbox is the own mailbox of a person.
 */
export async function senderApproval(
	db: D1Database,
	mailboxId: string,
	senderId: string,
): Promise<SenderApprovalRecord | null> {
	const { table, where, flag } = ruleRow(mailboxId, senderId);
	const row = await db
		.prepare(`SELECT ${flag} AS approval, approved_recipients FROM ${table} WHERE ${where}`)
		.bind(mailboxId, senderId)
		.first<{ approval: number; approved_recipients: string }>();
	return row ? storedSenderApproval(row.approval, row.approved_recipients) : null;
}

/**
 * Adds addresses to the approved recipients of a sender in a mailbox, for a person who approved mail to them
 * with `approve_always`. The addresses are in lowercase. Returns the addresses that were not in the list,
 * `full` when the list has no room for them, and null when the sender has no row in the mailbox. A write
 * applies only to the list that it read, so two calls at the same time lose no address.
 */
export async function addApprovedRecipients(
	db: D1Database,
	mailboxId: string,
	senderId: string,
	addresses: readonly string[],
): Promise<string[] | "full" | null> {
	const { table, where } = ruleRow(mailboxId, senderId);
	for (let attempt = 0; attempt < 3; attempt++) {
		const stored = await db
			.prepare(`SELECT approved_recipients FROM ${table} WHERE ${where}`)
			.bind(mailboxId, senderId)
			.first<string>("approved_recipients");
		if (stored === null) return null;
		const current = parseStringList(stored);
		const known = new Set(current);
		const added = [...new Set(addresses)].filter((address) => !known.has(address));
		if (added.length === 0) return [];
		if (current.length + added.length > MAIL_APPROVAL_LIMITS.approvedRecipients) return "full";
		const written = await db
			.prepare(`UPDATE ${table} SET approved_recipients = ?3 WHERE ${where} AND approved_recipients = ?4`)
			.bind(mailboxId, senderId, JSON.stringify([...current, ...added]), stored)
			.run();
		if (written.meta.changes === 1) return added;
	}
	throw new Error(`the approved recipients of ${senderId} in ${mailboxId} changed during each attempt to add to them`);
}

/** The changes of `updateAgentMailApproval`. A field that is undefined does not change. */
export interface AgentMailApprovalChanges {
	requires_approval?: boolean | undefined;
	approved_recipients?: readonly string[] | undefined;
	auto_cc?: readonly string[] | undefined;
}

/**
 * Changes the approval rule of the own mailbox of an agent or a service account. Returns false when no agent
 * has that id. Each id of `auto_cc` must be a person who is not archived and not deleted: the statement checks
 * it, so a person who leaves during the call is not stored. It then changes nothing and returns `invalid`.
 */
export async function updateAgentMailApproval(
	db: D1Database,
	id: string,
	changes: AgentMailApprovalChanges,
): Promise<boolean | "invalid"> {
	const autoCc = changes.auto_cc === undefined ? null : JSON.stringify([...changes.auto_cc]);
	const result = await db
		.prepare(
			`UPDATE principals SET mail_approval = COALESCE(?2, mail_approval),
				approved_recipients = COALESCE(?3, approved_recipients), auto_cc = COALESCE(?4, auto_cc)
			WHERE id = ?1 AND kind = 'agent' AND deleted_at IS NULL AND (?4 IS NULL OR NOT EXISTS (
				SELECT 1 FROM json_each(?4) wanted WHERE NOT EXISTS (
					SELECT 1 FROM principals person WHERE person.id = wanted.value AND person.kind = 'human'
						AND person.archived_at IS NULL AND person.deleted_at IS NULL)))`,
		)
		.bind(
			id,
			changes.requires_approval === undefined ? null : changes.requires_approval ? 1 : 0,
			changes.approved_recipients === undefined ? null : JSON.stringify([...changes.approved_recipients]),
			autoCc,
		)
		.run();
	if (result.meta.changes === 1) return true;
	if (autoCc === null) return false;
	const exists = await db
		.prepare("SELECT 1 AS found FROM principals WHERE id = ? AND kind = 'agent' AND deleted_at IS NULL")
		.bind(id)
		.first();
	return exists ? "invalid" : false;
}

/** A person of the copy list of an agent, with the primary address. */
export interface AutoCcPerson {
	principal_id: string;
	display_name: string;
	address: string;
}

/**
 * The people of the copy list of an agent who get a copy now, in the order of the list: each person who is
 * not archived and not deleted. A person who left gets no copy, and the list keeps the id.
 */
export async function autoCcPeople(db: D1Database, agent: Pick<PrincipalRecord, "auto_cc">): Promise<AutoCcPerson[]> {
	if (agent.auto_cc.length === 0) return [];
	const { results } = await db
		.prepare(
			`SELECT p.id AS principal_id, p.display_name, a.address FROM json_each(?1) wanted
			JOIN principals p ON p.id = wanted.value AND p.kind = 'human' AND p.archived_at IS NULL AND p.deleted_at IS NULL
			JOIN addresses a ON a.principal_id = p.id AND a.is_primary = 1
			ORDER BY wanted.key`,
		)
		.bind(JSON.stringify(agent.auto_cc))
		.all<AutoCcPerson>();
	return results;
}

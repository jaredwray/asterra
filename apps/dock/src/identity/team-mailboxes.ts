import { MAILBOX_MEMBER_SCOPES, type MailboxMemberScope, TEAM_MAILBOX_LIMITS } from "@asterra/contracts";
import { newId, OperationError } from "../platform/index.ts";
import {
	conflictOf,
	normalizeAddress,
	type SenderApprovalRecord,
	storedAgentScopes,
	storedSenderApproval,
} from "./store.ts";

/** The prefix of a team mailbox id. A principal id starts with `prn_`, so the two never collide. */
const TEAM_MAILBOX_PREFIX = "tmb";

/** One member of a team mailbox, with what the member can do in it. */
export interface TeamMailboxMemberRecord extends SenderApprovalRecord {
	principal_id: string;
	scopes: MailboxMemberScope[];
}

/**
 * The access of the organization to a team mailbox: what each person can do in it without a membership. An empty
 * `everyone_scopes`: only the members can use the mailbox. The two settings open the same access to each agent and
 * to each service account, without `mail.send` (`openScopes`).
 */
export interface TeamMailboxAccess {
	everyone_scopes: MailboxMemberScope[];
	open_to_agents: boolean;
	open_to_service_accounts: boolean;
}

/** A team mailbox as the directory stores it, with its members in the order in which they joined. */
export interface TeamMailboxRecord extends TeamMailboxAccess {
	id: string;
	display_name: string;
	address: string;
	member_ids: string[];
	members: TeamMailboxMemberRecord[];
	created_at: string;
}

/**
 * A mailbox that receives mail: the own mailbox of a principal, or a team mailbox. Its id names its
 * `MailboxDO` and the owner part of its R2 keys. `agent` is the own mailbox of an agent, as an owner or
 * an admin opens it: they can read it, and nothing more. `delegated` is the own mailbox of a person, as a
 * delegate of that person opens it (`mailbox-delegates.ts`).
 */
export interface MailboxRecord {
	id: string;
	kind: "personal" | "team" | "delegated" | "agent";
	address: string;
	display_name: string;
}

/** A team mailbox or a delegated mailbox for a principal that can use it, with the scopes of the principal in it. */
export interface MemberMailboxRecord extends MailboxRecord, SenderApprovalRecord {
	scopes: MailboxMemberScope[];
}

/** The columns of a membership or a grant, as the directory stores them. */
export interface StoredMembership {
	scopes: string;
	approval: number;
	approved_recipients: string;
}

/** The scopes and the approval rule of a stored membership or grant. */
export function parseMembership(row: StoredMembership): SenderApprovalRecord & { scopes: MailboxMemberScope[] } {
	return { scopes: parseMemberScopes(row.scopes), ...storedSenderApproval(row.approval, row.approved_recipients) };
}

/** What `addTeamMailboxMember` and `setMailboxDelegate` change. A field that is undefined keeps its value. */
export interface MembershipChanges {
	scopes?: readonly MailboxMemberScope[] | undefined;
	requires_approval?: boolean | undefined;
	approved_recipients?: readonly string[] | undefined;
}

/** The columns of the access of the organization, as the directory stores them. */
interface StoredAccess {
	everyone_scopes: string;
	open_to_agents: number;
	open_to_service_accounts: number;
}

type TeamMailboxRow = Omit<TeamMailboxRecord, "member_ids" | "members" | keyof TeamMailboxAccess> & StoredAccess;

/**
 * The scopes of a membership, from the stored JSON list. A value that is not a list of mail scopes gives
 * no scope for the unknown parts, so a bad row never gives access.
 */
export function parseMemberScopes(stored: string): MailboxMemberScope[] {
	let value: unknown;
	try {
		value = JSON.parse(stored);
	} catch {
		return [];
	}
	return Array.isArray(value) ? MAILBOX_MEMBER_SCOPES.filter((scope) => value.includes(scope)) : [];
}

/** The stored form of the scopes of a membership: in the order of `MAILBOX_MEMBER_SCOPES`, each one time. */
export function storedMemberScopes(scopes: readonly MailboxMemberScope[]): string {
	return JSON.stringify(MAILBOX_MEMBER_SCOPES.filter((scope) => scopes.includes(scope)));
}

function withMembers(row: TeamMailboxRow, members: TeamMailboxMemberRecord[]): TeamMailboxRecord {
	return {
		...row,
		everyone_scopes: parseMemberScopes(row.everyone_scopes),
		open_to_agents: row.open_to_agents === 1,
		open_to_service_accounts: row.open_to_service_accounts === 1,
		member_ids: members.map((member) => member.principal_id),
		members,
	};
}

const TEAM_MAILBOX_SELECT = `SELECT id, display_name, address, created_at, everyone_scopes, open_to_agents,
	open_to_service_accounts FROM team_mailboxes`;

export function isTeamMailboxId(id: string): boolean {
	return id.startsWith(`${TEAM_MAILBOX_PREFIX}_`);
}

async function membersOf(db: D1Database, mailboxId: string): Promise<TeamMailboxMemberRecord[]> {
	const { results } = await db
		.prepare(
			`SELECT principal_id, scopes, approval, approved_recipients FROM team_mailbox_members
			WHERE mailbox_id = ? ORDER BY created_at, principal_id`,
		)
		.bind(mailboxId)
		.all<StoredMembership & { principal_id: string }>();
	return results.map((row) => ({ principal_id: row.principal_id, ...parseMembership(row) }));
}

export async function getTeamMailbox(db: D1Database, id: string): Promise<TeamMailboxRecord | null> {
	const row = await db.prepare(`${TEAM_MAILBOX_SELECT} WHERE id = ?`).bind(id).first<TeamMailboxRow>();
	return row ? withMembers(row, await membersOf(db, id)) : null;
}

/** Every team mailbox, by name, each with its members in the order in which they joined. */
export async function listTeamMailboxes(db: D1Database): Promise<TeamMailboxRecord[]> {
	type MemberRow = StoredMembership & { mailbox_id: string; principal_id: string };
	const [mailboxes, members] = await db.batch<TeamMailboxRow | MemberRow>([
		db.prepare(`${TEAM_MAILBOX_SELECT} ORDER BY display_name, id`),
		db.prepare(
			`SELECT mailbox_id, principal_id, scopes, approval, approved_recipients FROM team_mailbox_members
			ORDER BY created_at, principal_id`,
		),
	]);
	const byMailbox = new Map<string, TeamMailboxMemberRecord[]>();
	for (const row of (members?.results ?? []) as MemberRow[]) {
		const member = { principal_id: row.principal_id, ...parseMembership(row) };
		byMailbox.set(row.mailbox_id, [...(byMailbox.get(row.mailbox_id) ?? []), member]);
	}
	return ((mailboxes?.results ?? []) as TeamMailboxRow[]).map((row) => withMembers(row, byMailbox.get(row.id) ?? []));
}

/**
 * Creates a team mailbox and its first members in one transaction. Returns null, and writes nothing, while a
 * directory reset is in progress: the reset pauses the mailboxes that exist when it starts.
 */
export async function createTeamMailbox(
	db: D1Database,
	input: { display_name: string; address: string; member_ids: readonly string[]; created_by: string },
): Promise<TeamMailboxRecord | null> {
	const id = newId(TEAM_MAILBOX_PREFIX);
	const now = new Date().toISOString();
	const memberIds = [...new Set(input.member_ids)];
	try {
		const [created] = await db.batch([
			db
				.prepare(
					`INSERT INTO team_mailboxes (id, display_name, address, created_by, created_at)
					SELECT ?1, ?2, ?3, ?4, ?5 WHERE NOT EXISTS (SELECT 1 FROM setup_lock WHERE token IS NOT NULL)`,
				)
				.bind(id, input.display_name, normalizeAddress(input.address), input.created_by, now),
			...memberIds.map((principalId) =>
				db
					.prepare(
						`INSERT INTO team_mailbox_members (mailbox_id, principal_id, added_by, created_at)
						SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM team_mailboxes WHERE id = ?1)
						AND EXISTS (SELECT 1 FROM principals WHERE id = ?2 AND deleted_at IS NULL)`,
					)
					.bind(id, principalId, input.created_by, now),
			),
		]);
		if (!created?.meta.changes) return null;
	} catch (error) {
		throw conflictOf(error) ?? error;
	}
	return getTeamMailbox(db, id);
}

/** Changes the name of a team mailbox. Returns false when the mailbox is gone, for example after a reset. */
export async function renameTeamMailbox(db: D1Database, id: string, displayName: string): Promise<boolean> {
	const result = await db
		.prepare("UPDATE team_mailboxes SET display_name = ? WHERE id = ?")
		.bind(displayName, id)
		.run();
	return result.meta.changes === 1;
}

/** Sets the access of the organization to a team mailbox. Returns false when the mailbox is gone. */
export async function setTeamMailboxAccess(db: D1Database, id: string, access: TeamMailboxAccess): Promise<boolean> {
	const result = await db
		.prepare(
			"UPDATE team_mailboxes SET everyone_scopes = ?2, open_to_agents = ?3, open_to_service_accounts = ?4 WHERE id = ?1",
		)
		.bind(
			id,
			storedMemberScopes(access.everyone_scopes),
			access.open_to_agents ? 1 : 0,
			access.open_to_service_accounts ? 1 : 0,
		)
		.run();
	return result.meta.changes === 1;
}

/**
 * Adds a member with these scopes, or gives a member these scopes. Without `scopes`, a new member gets each
 * scope, and a member keeps its scopes: a second call changes nothing. The approval rule of the member
 * (`mail-approval.ts`) changes in the same way: a new member has no rule, and a member keeps its rule. Returns
 * false when the mailbox has the most members that it can have, or when the principal was deleted during the
 * request. The membership alone decides what the member can do in the mailbox: the call changes nothing on
 * the member itself.
 */
export async function addTeamMailboxMember(
	db: D1Database,
	mailboxId: string,
	principalId: string,
	addedBy: string,
	changes: MembershipChanges = {},
): Promise<boolean> {
	const stored = changes.scopes === undefined ? null : storedMemberScopes(changes.scopes);
	const approval = changes.requires_approval === undefined ? null : changes.requires_approval ? 1 : 0;
	const approved = changes.approved_recipients === undefined ? null : JSON.stringify([...changes.approved_recipients]);
	const [updated, inserted] = await db.batch([
		// A member takes no new place, so the count does not apply to a change of its scopes.
		db
			.prepare(
				`UPDATE team_mailbox_members SET scopes = COALESCE(?3, scopes), approval = COALESCE(?4, approval),
					approved_recipients = COALESCE(?5, approved_recipients)
				WHERE mailbox_id = ?1 AND principal_id = ?2`,
			)
			.bind(mailboxId, principalId, stored, approval, approved),
		// The count is in the statement, so two parallel calls cannot go past the limit. A member has a row,
		// so the insert then changes nothing.
		db
			.prepare(
				`INSERT INTO team_mailbox_members (mailbox_id, principal_id, added_by, created_at, scopes, approval,
					approved_recipients)
				SELECT ?1, ?2, ?3, ?4, ?6, ?7, ?8
				WHERE (SELECT COUNT(*) FROM team_mailbox_members WHERE mailbox_id = ?1) < ?5
				AND EXISTS (SELECT 1 FROM principals WHERE id = ?2 AND deleted_at IS NULL)
				ON CONFLICT DO NOTHING`,
			)
			.bind(
				mailboxId,
				principalId,
				addedBy,
				new Date().toISOString(),
				TEAM_MAILBOX_LIMITS.members,
				stored ?? storedMemberScopes(MAILBOX_MEMBER_SCOPES),
				approval ?? 0,
				approved ?? "[]",
			),
	]);
	return updated?.meta.changes === 1 || inserted?.meta.changes === 1;
}

export async function removeTeamMailboxMember(db: D1Database, mailboxId: string, principalId: string): Promise<void> {
	await db
		.prepare("DELETE FROM team_mailbox_members WHERE mailbox_id = ? AND principal_id = ?")
		.bind(mailboxId, principalId)
		.run();
}

/** A mailbox for a member or a delegate, from a row with the columns of the membership or the grant. */
export function toMemberMailbox(row: MailboxRecord & StoredMembership): MemberMailboxRecord {
	const { approval: _approval, ...mailbox } = row;
	return { ...mailbox, ...parseMembership(row) };
}

/** The team mailboxes that a principal is a member of, by name, each with the scopes of the membership. */
export async function teamMembershipsOf(db: D1Database, principalId: string): Promise<MemberMailboxRecord[]> {
	const { results } = await db
		.prepare(
			`SELECT t.id, 'team' AS kind, t.address, t.display_name, m.scopes, m.approval, m.approved_recipients
			FROM team_mailboxes t JOIN team_mailbox_members m ON m.mailbox_id = t.id
			WHERE m.principal_id = ? ORDER BY t.display_name, t.id`,
		)
		.bind(principalId)
		.all<MailboxRecord & StoredMembership>();
	return results.map(toMemberMailbox);
}

/**
 * A team mailbox `t` with the two things that give the principal `?1` access to it: its membership, and the
 * access of the organization with the kind and the account scopes of the principal.
 */
const ACCESS_SELECT = `SELECT t.id, t.address, t.display_name, t.everyone_scopes, t.open_to_agents,
	t.open_to_service_accounts, m.scopes, m.approval, m.approved_recipients, p.id AS principal_id,
	p.kind AS principal_kind, p.service, p.agent_scopes
	FROM team_mailboxes t LEFT JOIN team_mailbox_members m ON m.mailbox_id = t.id AND m.principal_id = ?1
	JOIN principals p ON p.id = ?1 AND p.deleted_at IS NULL`;

type AccessRow = Pick<MailboxRecord, "id" | "address" | "display_name"> &
	StoredAccess &
	(StoredMembership | { scopes: null }) & {
		principal_id: string;
		principal_kind: "human" | "agent";
		service: number;
		agent_scopes: string | null;
	};

/**
 * What the access of the organization gives this principal in the mailbox. A person gets each scope of
 * `everyone_scopes`. An agent or a service account gets them only when the mailbox is open to its kind.
 *
 * - It never gets `mail.send`. The approval rule of a sender is on its membership, so an agent sends from a team
 *   mailbox only as a member.
 * - A membership decides for one account without its account scopes. An access for each agent has no such decision,
 *   so the account scopes must have each scope too. Chat and Drive have the same rule.
 */
function openScopes(row: AccessRow): MailboxMemberScope[] {
	const everyone = parseMemberScopes(row.everyone_scopes);
	if (row.principal_kind === "human") return everyone;
	if ((row.service === 1 ? row.open_to_service_accounts : row.open_to_agents) !== 1) return [];
	const account = storedAgentScopes({ id: row.principal_id, service: row.service, agent_scopes: row.agent_scopes });
	return everyone.filter((scope) => scope !== "mail.send" && account.includes(scope));
}

/**
 * The mailbox with what the principal of the row can do in it, or null for no access. A member has the scopes of
 * its membership and the scopes of the access of the organization. The approval rule of a membership applies to
 * each send of the member, also when `mail.send` comes from the access of the organization.
 */
function accessibleMailbox(row: AccessRow): MemberMailboxRecord | null {
	const open = openScopes(row);
	const member = row.scopes === null ? null : parseMembership(row);
	if (!member && open.length === 0) return null;
	return {
		id: row.id,
		kind: "team",
		address: row.address,
		display_name: row.display_name,
		scopes: MAILBOX_MEMBER_SCOPES.filter((scope) => open.includes(scope) || member?.scopes.includes(scope)),
		requires_approval: member?.requires_approval ?? false,
		approved_recipients: member?.approved_recipients ?? [],
	};
}

/**
 * What a principal can do in a team mailbox now, as a member or through the access of the organization. Null
 * when it cannot use the mailbox.
 */
export async function teamMailboxScopes(
	db: D1Database,
	mailboxId: string,
	principalId: string,
): Promise<MailboxMemberScope[] | null> {
	const row = await db.prepare(`${ACCESS_SELECT} WHERE t.id = ?2`).bind(principalId, mailboxId).first<AccessRow>();
	return row ? (accessibleMailbox(row)?.scopes ?? null) : null;
}

/** True for a member of the team mailbox. The access of the organization makes no principal a member. */
export async function isTeamMailboxMember(db: D1Database, mailboxId: string, principalId: string): Promise<boolean> {
	const row = await db
		.prepare("SELECT 1 AS member FROM team_mailbox_members WHERE mailbox_id = ? AND principal_id = ?")
		.bind(mailboxId, principalId)
		.first();
	return row !== null;
}

/** The team mailboxes that a principal can use, by name, each with what the principal can do in it. */
export async function teamMailboxesOf(db: D1Database, principalId: string): Promise<MemberMailboxRecord[]> {
	const { results } = await db
		.prepare(
			`${ACCESS_SELECT} WHERE m.principal_id IS NOT NULL OR t.everyone_scopes <> '[]'
			ORDER BY t.display_name, t.id`,
		)
		.bind(principalId)
		.all<AccessRow>();
	return results.flatMap((row) => accessibleMailbox(row) ?? []);
}

/**
 * The team mailbox with this id, for a principal that can use it. Throws `not_found` for an unknown id and
 * `forbidden` for a principal without access, or without one of the scopes in `needed`. Each call reads the
 * directory, so removed access and a removed scope end at once.
 */
export async function teamMailboxFor(
	db: D1Database,
	mailboxId: string,
	principalId: string,
	needed: readonly MailboxMemberScope[] = [],
): Promise<MemberMailboxRecord> {
	const row = await db.prepare(`${ACCESS_SELECT} WHERE t.id = ?2`).bind(principalId, mailboxId).first<AccessRow>();
	if (!row) throw new OperationError("not_found", "No team mailbox has that id.");
	const mailbox = accessibleMailbox(row);
	if (!mailbox) {
		throw new OperationError(
			"forbidden",
			"You are not a member of this team mailbox. An owner or an admin can add you.",
		);
	}
	const missing = needed.filter((scope) => !mailbox.scopes.includes(scope));
	if (missing.length > 0) {
		throw new OperationError(
			"forbidden",
			row.scopes === null
				? `The access of the organization to this team mailbox does not give you ${missing.join(", ")}. An owner or an admin can add you as a member.`
				: `Your membership of this team mailbox does not have ${missing.join(", ")}. An owner or an admin can add it.`,
		);
	}
	return mailbox;
}

const AGENT_MAILBOX_SELECT = `SELECT p.id AS id, 'agent' AS kind, a.address AS address, p.display_name AS display_name,
	p.service AS service
	FROM principals p JOIN addresses a ON a.principal_id = p.id AND a.is_primary = 1
	WHERE p.kind = 'agent'`;

/** The own mailbox of an agent in the list of an owner or an admin. A service account is an agent row. */
export interface AgentMailboxRecord extends MailboxRecord {
	/** True for the mailbox of a service account. */
	service: boolean;
}

/**
 * The own mailbox of each agent and each service account, by name. Only owners and admins get this list
 * (`canReadAgentMailboxes`).
 */
export async function agentMailboxes(db: D1Database): Promise<AgentMailboxRecord[]> {
	const { results } = await db
		.prepare(`${AGENT_MAILBOX_SELECT} ORDER BY p.display_name, p.id`)
		.all<MailboxRecord & { service: number }>();
	return results.map((row) => ({ ...row, service: row.service === 1 }));
}

/**
 * The own mailbox of an agent, for an owner or an admin. Throws `not_found` for an unknown id and for a
 * deleted principal, and `forbidden` for a person: the mailbox of a person is private. An archived agent
 * keeps its mailbox, so they can still read it. Each call reads the directory.
 */
export async function agentMailboxFor(db: D1Database, principalId: string): Promise<MailboxRecord> {
	// A deleted principal has no address, so the join leaves it out.
	const agent = await db.prepare(`${AGENT_MAILBOX_SELECT} AND p.id = ?`).bind(principalId).first<MailboxRecord>();
	if (agent) return { id: agent.id, kind: "agent", address: agent.address, display_name: agent.display_name };
	const exists = await db
		.prepare("SELECT 1 AS found FROM principals WHERE id = ? AND deleted_at IS NULL")
		.bind(principalId)
		.first();
	if (!exists) throw new OperationError("not_found", "No principal has that id.");
	throw new OperationError(
		"forbidden",
		"The mailbox of a person is private. Owners and admins can read the mailbox of an agent only.",
	);
}

const MAILBOX_BY_ADDRESS = `SELECT p.id AS id, 'personal' AS kind, primary_address.address AS address, p.display_name AS display_name
	FROM addresses target
	JOIN principals p ON p.id = target.principal_id
	JOIN addresses primary_address ON primary_address.principal_id = p.id AND primary_address.is_primary = 1
	WHERE target.address = ?1
	UNION ALL
	SELECT id, 'team' AS kind, address, display_name FROM team_mailboxes WHERE address = ?1
	UNION ALL
	SELECT t.id, 'team' AS kind, t.address, t.display_name
	FROM team_mailbox_aliases alias JOIN team_mailboxes t ON t.id = alias.mailbox_id
	WHERE alias.address = ?1`;

/**
 * The mailbox that receives mail for an address (a primary address or an alias), with its primary address,
 * or null when the address is unknown.
 */
export async function resolveMailboxAddress(db: D1Database, address: string): Promise<MailboxRecord | null> {
	return await db.prepare(MAILBOX_BY_ADDRESS).bind(normalizeAddress(address)).first<MailboxRecord>();
}

/** The mailbox with this id (a principal id or a team mailbox id), with its current address, or null. */
export async function getMailbox(db: D1Database, id: string): Promise<MailboxRecord | null> {
	if (isTeamMailboxId(id)) {
		return await db
			.prepare("SELECT id, 'team' AS kind, address, display_name FROM team_mailboxes WHERE id = ?")
			.bind(id)
			.first<MailboxRecord>();
	}
	return await db
		.prepare(
			`SELECT p.id AS id, 'personal' AS kind, a.address AS address, p.display_name AS display_name
			FROM principals p JOIN addresses a ON a.principal_id = p.id AND a.is_primary = 1 WHERE p.id = ?`,
		)
		.bind(id)
		.first<MailboxRecord>();
}

/**
 * Who owns a mailbox: `team` for a team mailbox, `human` for the own mailbox of a person, and `agent` for
 * the own mailbox of an agent or a service account. Null for an id that the directory does not know.
 */
export async function mailboxOwnerKind(db: D1Database, id: string): Promise<"team" | "human" | "agent" | null> {
	if (isTeamMailboxId(id)) return "team";
	const kind = await db.prepare("SELECT kind FROM principals WHERE id = ?").bind(id).first<string>("kind");
	return kind === "human" || kind === "agent" ? kind : null;
}

/** The ids of every mailbox object: each principal and each team mailbox. A directory reset pauses them. */
export async function allMailboxIds(db: D1Database): Promise<string[]> {
	const { results } = await db.prepare("SELECT id FROM principals").all<{ id: string }>();
	let teams: { id: string }[] = [];
	try {
		teams = (await db.prepare("SELECT id FROM team_mailboxes").all<{ id: string }>()).results;
	} catch {
		// A directory from before migration 0005 has no team mailboxes. The reset must still work.
	}
	return [...results, ...teams].map(({ id }) => id);
}

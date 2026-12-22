import { EmailAddress, prefixedId, Timestamp } from "./common.ts";
import { DisplayName } from "./directory.ts";
import { APPROVAL_RULE_TEXT, ApprovedRecipients, MAIL_APPROVAL_LIMITS, SenderApproval } from "./mail-approval.ts";
import { defineOperation } from "./operation.ts";
import type { Scope } from "./scopes.ts";
import { z } from "./zod.ts";

const PrincipalId = prefixedId("prn");
const TeamMailboxId = prefixedId("tmb");

export const TEAM_MAILBOX_LIMITS = {
	/** The people and agents of one team mailbox. */
	members: 100,
} as const;

/**
 * What a member can do in a team mailbox. These are the mail scopes, for one mailbox: `mail.read` reads the
 * mail and the labels, `mail.modify` changes them, and `mail.send` sends from the address of the mailbox.
 * The rule is the same for a person, an agent and a service account. The scopes of the credential apply
 * too: a call needs its scope in the credential and in the membership.
 */
export const MAILBOX_MEMBER_SCOPES = ["mail.read", "mail.modify", "mail.send"] as const satisfies readonly Scope[];
export type MailboxMemberScope = (typeof MAILBOX_MEMBER_SCOPES)[number];

/** The scopes that an operation needs in the membership of a team mailbox: its mail scopes of the list above. */
export function mailboxMemberScopes(scopes: readonly string[]): MailboxMemberScope[] {
	return MAILBOX_MEMBER_SCOPES.filter((scope) => scopes.includes(scope));
}

/** A list of these scopes in the input of an operation: each one time. */
const MailboxScopes = z
	.array(z.enum(MAILBOX_MEMBER_SCOPES))
	.refine((scopes) => new Set(scopes).size === scopes.length, "must not name a scope two times");

/** The scopes of a membership or a grant in the input of an operation: one or more, each one time. */
export const MemberScopes = MailboxScopes.min(1);

/** One member of a team mailbox, with what the member can do in it. */
export const TeamMailboxMember = z.object({
	principal_id: z.string(),
	/** Of `MAILBOX_MEMBER_SCOPES`. An empty list: the member can do nothing in the mailbox. */
	scopes: z.array(z.string()),
	...SenderApproval,
});
export type TeamMailboxMember = z.infer<typeof TeamMailboxMember>;

/**
 * A mailbox with its own address that a list of people and agents shares. It is not a principal: it
 * has no credential and cannot sign in. Each member uses it with their own credential.
 */
export const TeamMailbox = z.object({
	id: z.string(),
	display_name: z.string(),
	address: z.string(),
	/** The ids of the people and agents that can use the mailbox, in the order of `members`. */
	member_ids: z.array(z.string()),
	/** Each member with its scopes in the mailbox, in the order in which they joined. */
	members: z.array(TeamMailboxMember),
	/** What each person of the organization can do in the mailbox. An empty list: only the members can use it. */
	everyone_scopes: z.array(z.string()),
	/** True when each agent can do the same, without `mail.send`. */
	open_to_agents: z.boolean(),
	/** True when each service account can do the same, without `mail.send`. */
	open_to_service_accounts: z.boolean(),
	created_at: Timestamp,
});
export type TeamMailbox = z.infer<typeof TeamMailbox>;

const ADMIN_ONLY = "Owners and admins only.";

/** What a membership gives to an agent or a service account. */
const AGENT_MEMBER =
	"The membership alone decides what an agent or a service account can do in the mailbox. Its account and its API tokens do not change, and it can use the mailbox at once with each token.";

export const listTeamMailboxes = defineOperation({
	name: "directory.list_team_mailboxes",
	summary: "List the team mailboxes of the organization",
	description:
		"Returns each team mailbox with its address and its members. A team mailbox is a shared mailbox. Each member has scopes in it: mail.read to read it, mail.modify to change it and mail.send to send from its address. everyone_scopes says what each person of the organization can do in it without a membership, and is empty when only the members can use it. open_to_agents and open_to_service_accounts tell if that access is also for those accounts. To get only the mailboxes that you can use, call mail.list_mailboxes. approved_recipients of a member is empty for a caller who is not an owner, an admin, a person who is a member of that mailbox, or the member of the row.",
	http: { method: "GET", path: "/api/v1/directory/team-mailboxes" },
	scopes: ["directory.read"],
	callers: ["human", "agent", "service"],
	annotations: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
	input: z.strictObject({}),
	output: z.object({ team_mailboxes: z.array(TeamMailbox) }),
	errors: [],
});

export const createTeamMailbox = defineOperation({
	name: "directory.create_team_mailbox",
	summary: "Create a team mailbox",
	description: [
		ADMIN_ONLY,
		"Creates a shared mailbox with its own address on one of the mail domains of the deployment, for example support@example.com.",
		"Each member (a person, an agent or a service account) gets mail.read, mail.modify and mail.send in the mailbox: it can read the mailbox, change it and send from its address.",
		"To give a member fewer scopes, call directory.add_team_mailbox_member with scopes.",
		AGENT_MEMBER,
		"The creator is not a member unless member_ids names them.",
	].join(" "),
	http: { method: "POST", path: "/api/v1/directory/team-mailboxes" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: false, openWorld: false },
	input: z.strictObject({
		display_name: DisplayName,
		address: EmailAddress,
		member_ids: z.array(PrincipalId).max(TEAM_MAILBOX_LIMITS.members).default([]),
	}),
	output: z.object({ team_mailbox: TeamMailbox }),
	errors: ["conflict", "not_found"],
});

export const updateTeamMailbox = defineOperation({
	name: "directory.update_team_mailbox",
	summary: "Change the name of a team mailbox",
	description: [
		ADMIN_ONLY,
		"Mail that the members send from the mailbox has the new name in From. The address, the mail, the labels and the members do not change.",
		"The address of a team mailbox cannot change.",
	].join(" "),
	http: { method: "POST", path: "/api/v1/directory/team-mailboxes/{mailbox_id}" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
	input: z.strictObject({ mailbox_id: TeamMailboxId, display_name: DisplayName }),
	output: z.object({ team_mailbox: TeamMailbox }),
	errors: ["not_found", "conflict"],
});

export const addTeamMailboxMember = defineOperation({
	name: "directory.add_team_mailbox_member",
	summary: "Give a person or an agent access to a team mailbox, or change what a member can do in it",
	description: [
		ADMIN_ONLY,
		"scopes says what the member can do in this mailbox: mail.read, mail.modify and mail.send. A new member without scopes gets the three.",
		"For a principal that is a member, scopes replaces the scopes of the membership. Without scopes, the membership does not change.",
		"The member can use the mailbox at once. A person uses it with each credential that holds the scopes. An agent uses it with each of its tokens.",
		AGENT_MEMBER,
		"An agent can never add itself. The outbound policy of an agent also applies to mail that it sends from a team mailbox.",
		`${APPROVAL_RULE_TEXT} requires_approval sets the rule for this member. The default for a new member is false. The people of the mailbox who can send from it with no approval, and each owner and admin of the organization, decide the pending drafts of the member.`,
		`approved_recipients replaces the list of the member, at most ${MAIL_APPROVAL_LIMITS.approvedRecipients} addresses. Without a field, the membership keeps its value.`,
	].join(" "),
	http: { method: "POST", path: "/api/v1/directory/team-mailboxes/{mailbox_id}/members" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
	input: z.strictObject({
		mailbox_id: TeamMailboxId,
		principal_id: PrincipalId,
		/** What the member can do in the mailbox. The default for a new member is each scope. */
		scopes: MemberScopes.optional(),
		/** True: the mail of the member from this mailbox waits for the approval of a person. */
		requires_approval: z.boolean().optional(),
		approved_recipients: ApprovedRecipients.optional(),
	}),
	output: z.object({ team_mailbox: TeamMailbox }),
	errors: ["not_found"],
});

export const removeTeamMailboxMember = defineOperation({
	name: "directory.remove_team_mailbox_member",
	summary: "Remove the access of a person or an agent to a team mailbox",
	description: `${ADMIN_ONLY} The membership ends at once. In a mailbox with everyone_scopes, a principal that the mailbox is open to keeps that access. The mail stays in the team mailbox.`,
	http: { method: "DELETE", path: "/api/v1/directory/team-mailboxes/{mailbox_id}/members/{principal_id}" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
	input: z.strictObject({ mailbox_id: TeamMailboxId, principal_id: PrincipalId }),
	output: z.object({ team_mailbox: TeamMailbox }),
	errors: ["not_found"],
});

export const setTeamMailboxAccess = defineOperation({
	name: "directory.set_team_mailbox_access",
	summary: "Open a team mailbox to everyone in the organization, or close it",
	description: [
		ADMIN_ONLY,
		"everyone_scopes says what each person of the organization can do in the mailbox: mail.read, mail.modify and mail.send. An empty list: only the members can use the mailbox.",
		"The call replaces the access. A member keeps its own scopes, and also gets the scopes of everyone. The setting includes the people who join the organization later.",
		"open_to_agents gives each agent the same access. open_to_service_accounts gives it to each service account. The two are false when you do not set them. A mailbox for its members only cannot be open to them.",
		"Such an account never gets mail.send from this setting, and it also needs the mail scopes in its own account. To send from the mailbox, an agent or a service account must be a member: the membership has its approval rule.",
		"The approval rule of a member also applies to a member who can send through this setting. A person who is not a member sends with no approval.",
	].join(" "),
	http: { method: "POST", path: "/api/v1/directory/team-mailboxes/{mailbox_id}/access" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
	input: z
		.strictObject({
			mailbox_id: TeamMailboxId,
			everyone_scopes: MailboxScopes,
			open_to_agents: z.boolean().default(false),
			open_to_service_accounts: z.boolean().default(false),
		})
		.refine(
			(input) => input.everyone_scopes.length > 0 || (!input.open_to_agents && !input.open_to_service_accounts),
			"a team mailbox for its members only cannot be open to agents or service accounts",
		),
	output: z.object({ team_mailbox: TeamMailbox }),
	errors: ["not_found", "conflict"],
});

export const teamMailboxOperations = {
	"directory.list_team_mailboxes": listTeamMailboxes,
	"directory.create_team_mailbox": createTeamMailbox,
	"directory.update_team_mailbox": updateTeamMailbox,
	"directory.set_team_mailbox_access": setTeamMailboxAccess,
	"directory.add_team_mailbox_member": addTeamMailboxMember,
	"directory.remove_team_mailbox_member": removeTeamMailboxMember,
} as const;

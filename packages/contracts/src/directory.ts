import { EmailAddress, ID_CHARS, prefixedId, Timestamp } from "./common.ts";
import { ApprovedRecipients, MAIL_APPROVAL_LIMITS } from "./mail-approval.ts";
import { defineOperation } from "./operation.ts";
import { PASSKEY_LIMITS } from "./passkeys.ts";
import { ALL_SCOPES, type Scope } from "./scopes.ts";
import { SERVICES, ServiceSettings } from "./services.ts";
import { INVITE_DAYS, PASSWORD_MAX_LENGTH, Password, SESSION_LIMITS, TotpCode } from "./signin.ts";
import { z } from "./zod.ts";

const PrincipalId = prefixedId("prn");

const ScopeName = z.enum(ALL_SCOPES as [Scope, ...Scope[]]);

/** A display name that is safe in a From header and in agent instructions. */
export const DisplayName = z
	.string()
	.trim()
	.min(1)
	.max(100)
	.refine(
		(name) => !/[\p{Cc}"<>\\]/u.test(name),
		"must not contain control characters, quotes, angle brackets or backslashes",
	);

/**
 * What a service account or a token is for: one line of text, at most 500 characters, without control
 * characters. An empty text has no description.
 */
export const Description = z
	.string()
	.trim()
	.max(500)
	.refine((text) => !/\p{Cc}/u.test(text), "must not contain control characters");

/** A domain (`example.com`) or one address (`ada@example.com`). */
export const AllowlistEntry = z
	.string()
	.trim()
	.toLowerCase()
	.max(254)
	.regex(
		/^(?:[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/,
		"must be a domain such as example.com or an address such as ada@example.com",
	);

export const OutboundPolicy = z.object({
	/**
	 * `internal-only`: only recipients in this deployment (the default for a new agent).
	 * `allowlist`: those recipients, plus the listed domains and addresses. `any`: every recipient.
	 * The policy also limits the webhooks that the agent creates: `any` allows each host, `allowlist`
	 * allows a host that is a domain in the list, and `internal-only` allows no webhook.
	 */
	mode: z.enum(["internal-only", "allowlist", "any"]),
	allowlist: z.array(z.string()),
});
export type OutboundPolicy = z.infer<typeof OutboundPolicy>;

/**
 * The approval rule of the own mailbox of an agent or a service account, and the copies of its mail.
 * `mail.send` applies it to each message that the agent sends from its own mailbox.
 */
export const AgentMailApproval = z.object({
	/**
	 * True (the default): each message of the agent from its own mailbox waits as a pending draft for the
	 * approval of a person, also a message to a recipient in this deployment. A message to only the address of
	 * the mailbox itself does not wait.
	 */
	requires_approval: z.boolean(),
	/**
	 * The addresses that the agent can mail from its own mailbox with no approval, in lowercase. A message
	 * goes out with no approval only when each of its recipients is in the list.
	 */
	approved_recipients: z.array(z.string()),
	/**
	 * The ids of the people who get a copy of each message that the agent sends from its own mailbox with no
	 * approval. `mail.send` adds their addresses to Cc. A person who is archived or deleted gets no copy.
	 */
	auto_cc: z.array(z.string()),
});
export type AgentMailApproval = z.infer<typeof AgentMailApproval>;

/** The setting of an agent or a service account: can it accept suggestions in the docs that it can edit? */
export const AgentSuggestions = z.object({
	/** `default` uses `agents_accept` of comments.get_settings. */
	setting: z.enum(["default", "on", "off"]),
	/** The result now: true when the agent can accept a suggestion. It still needs the editor role for the doc. */
	allowed: z.boolean(),
});
export type AgentSuggestions = z.infer<typeof AgentSuggestions>;

export const Principal = z.object({
	id: z.string(),
	/**
	 * `service`: a service account. It gives a script or a system access through the API, with tokens
	 * that owners and admins manage. In mail, Drive and Chat it acts as an agent, and each agent rule
	 * applies to it.
	 */
	kind: z.enum(["human", "agent", "service"]),
	display_name: z.string(),
	address: z.string(),
	/** The role of a human in the organization. Agents have no role. */
	org_role: z.enum(["owner", "admin", "member"]).nullable(),
	/** The human who is accountable for an agent. */
	sponsor_id: z.string().nullable(),
	/** Who an agent can send mail to, and which hosts its webhooks and its image imports can use. Null for humans. */
	outbound_policy: OutboundPolicy.nullable(),
	/**
	 * The approval rule of the own mailbox of an agent or a service account. Null for humans. In the directory
	 * list, also null for a caller who is not the agent and does not manage it: the rule has addresses.
	 */
	mail_approval: AgentMailApproval.nullable(),
	/**
	 * The setting that lets an agent or a service account accept suggestions in docs. Null for humans, who need no
	 * setting. In the directory list, also null for a caller who is not the agent and does not manage it.
	 */
	suggestion_accept: AgentSuggestions.nullable(),
	created_at: Timestamp,
	/** When an owner or an admin archived the principal. An archived principal cannot sign in or use a credential. */
	archived_at: Timestamp.nullable(),
	/** What a service account is for. Null for a person and an agent. */
	description: z.string().nullable(),
	/** Who created the principal. Null for the owner from setup and for a principal from before this field. */
	created_by: z.string().nullable(),
});
export type Principal = z.infer<typeof Principal>;

/** The choices of a lifetime for a new API token, in days. A token can also have a custom end or no end. */
export const API_KEY_TTL_DAYS = [1, 7, 30, 90, 180] as const;

export const API_KEY_LIMITS = {
	/** The longest lifetime of a token with an end, in days. */
	maxDays: 730,
	/** A custom end must be at least this many seconds after the request. */
	minSeconds: 60,
	/** The characters of a label. */
	labelChars: 100,
	/** The characters of a description of a token or of a service account. */
	descriptionChars: 500,
	/** The minutes that the old secret works after a rotation: the default, and the most. */
	rotationOverlapMinutes: { default: 60, max: 1440 },
	/** The owners and admins get a notice this many days before a token of a service account ends. */
	expiryNoticeDays: 7,
} as const;

export const ApiKey = z.object({
	id: z.string(),
	principal_id: z.string(),
	label: z.string(),
	/** What the token is for. Null when nobody wrote one. */
	description: z.string().nullable(),
	/**
	 * The scopes that a token of a person gives. A token of an agent or a service account has no scopes: it only
	 * proves the identity, so this list is empty.
	 */
	scopes: z.array(z.string()),
	/** The principal who created the token. */
	created_by: z.string(),
	created_at: Timestamp,
	last_used_at: Timestamp.nullable(),
	/** When the token stops. Null for a token without an end. */
	expires_at: Timestamp.nullable(),
	/** True when `expires_at` is past. An expired token does not work. */
	expired: z.boolean(),
	revoked: z.boolean(),
	revoked_at: Timestamp.nullable(),
	/** The principal who revoked the token. Null for a token that is not revoked, or that a delete of its principal revoked. */
	revoked_by: z.string().nullable(),
	/** When the secret of the token last changed (`account.rotate_api_key`). Null for a token that never rotated. */
	rotated_at: Timestamp.nullable(),
	/** The principal who made the last rotation. */
	rotated_by: z.string().nullable(),
	/** Until when the secret before the last rotation also works. Null when no old secret works. */
	previous_secret_expires_at: Timestamp.nullable(),
});
export type ApiKey = z.infer<typeof ApiKey>;

/** A new token. The secret is returned once and is never stored in clear text. */
export const CreatedApiKey = ApiKey.extend({ secret: z.string() });
export type CreatedApiKey = z.infer<typeof CreatedApiKey>;

/**
 * An invite link for a person who has no password yet. The person opens it, chooses a password, and is signed
 * in. It works one time, until `expires_at`. The secret is after the `#` of `url`, and it shows only once.
 */
export const Invite = z.object({ url: z.string(), expires_at: Timestamp });
export type Invite = z.infer<typeof Invite>;

/** The rules of an invite link, for the operations that make one. */
const INVITE_RULES = [
	`An invite link works one time, for ${INVITE_DAYS} days. The person opens it, chooses a password, and is signed in.`,
	"Anyone with the link can set the password of the account, so send it to the person only. The link shows only once.",
];

const READ = { readOnly: true, destructive: false, idempotent: true, openWorld: false } as const;

export const whoami = defineOperation({
	name: "account.whoami",
	summary: "Get the principal and the scopes of this credential",
	description: [
		"Returns who you are (a human, an agent or a service account), your address, and the scopes that the current credential holds.",
		"missing_scopes lists the scopes that the credential does not hold, with the operations that need each one.",
		"An API token and an OAuth connection of an agent or a service account only prove its identity. Its scopes are the account scopes: they apply to its own mailbox, its own drive, its own calendar and the actions that have no mailbox, room or drive.",
		"In a team mailbox, a room and a shared drive, the membership decides what an agent can do, and it needs no scope on its account. A team mailbox that is open to each agent also needs the scope on the account. An item that a person shares with it works in the same way.",
		"The scopes of an API token of a person do not change: get a new token.",
		"services lists the services that are on in this organization. An operation of each other service gives the error service_disabled.",
		"session_ends_at is the end of a browser session: the idle limit or the absolute limit, whichever is first. It is null for an API token and an OAuth connection.",
	].join(" "),
	http: { method: "GET", path: "/api/v1/account" },
	scopes: ["account.read"],
	callers: ["human", "agent", "service"],
	annotations: READ,
	input: z.strictObject({}),
	output: z.object({
		principal: Principal,
		scopes: z.array(z.string()),
		/**
		 * The scopes that a credential of your kind can hold and this credential does not hold, with the
		 * operations that need each one. Empty when the credential holds each scope of its kind.
		 */
		missing_scopes: z.array(
			z.object({
				scope: z.string(),
				description: z.string(),
				operations: z.array(z.string()),
			}),
		),
		/** The core services that are on for the organization. */
		services: z.array(z.enum(SERVICES)),
		/** `oauth`: an access token that an MCP client got through OAuth. */
		credential: z.enum(["session", "api_key", "oauth"]),
		/** How a human signs in to the web app. Null for an agent and a service account, which never sign in. */
		sign_in: z
			.object({
				/** False until somebody sets a password. Without one, the person can sign in only with a passkey. */
				password_set: z.boolean(),
				/** True when a sign-in with the password also needs a code from an authenticator app. */
				totp_enabled: z.boolean(),
			})
			.nullable(),
		/**
		 * The end of a browser session, as the session has it at this read: the idle limit or the absolute limit
		 * of the organization, whichever is first. A later use can move the idle limit. Null for an API token and
		 * an OAuth connection.
		 */
		session_ends_at: Timestamp.nullable(),
	}),
	errors: [],
});

export const DIRECTORY_LIMITS = {
	/** The domains and the addresses in the outbound allowlist of one agent. */
	allowlistEntries: 100,
	/** The principals of one page of `directory.list_principals`, at most. */
	pageSize: 200,
	/** The principals of a page when the call gives no limit. */
	defaultPageSize: 100,
	/** The characters of a query. */
	queryChars: 100,
	/** The ids, and the handles, of one call of `directory.get_principals`, at most. */
	lookupSize: 100,
	/** The characters of the ids, and of the handles, of one call of `directory.get_principals`, at most. */
	lookupChars: 4000,
	/** The characters of one handle. An address has no more. */
	handleChars: 254,
} as const;

/** A principal in the directory list, with the handle that a mention in Chat uses. */
export const DirectoryEntry = Principal.extend({
	/**
	 * The handle of a mention in Chat: write "@" and the handle. It is the part of the address before the
	 * "@", or the full address when a different principal has the same part. Null when the address has
	 * no form of a handle.
	 */
	handle: z.string().nullable(),
});
export type DirectoryEntry = z.infer<typeof DirectoryEntry>;

export const listPrincipals = defineOperation({
	name: "directory.list_principals",
	summary: "List or find the people and agents of the organization",
	description: [
		"Returns the humans, agents and service accounts with their address, role, sponsor, the handle for a mention in Chat and, for an agent or a service account, its outbound mail policy.",
		"The agents and the service accounts come first, then the humans, each in the order of the names.",
		"mail_approval has the approval rule of the own mailbox of an agent or a service account. It is null for a human, who has no rule. It is also null for an agent or a service account when you are not that account and do not manage it: the rule has addresses. Null does not tell that the rule is off. suggestion_accept tells if the account can accept suggestions in docs, and it is null in the same cases.",
		"Set kind to get only humans, only agents or only service accounts.",
		"Set query to get only the principals whose name or address has that text, in each letter case and without accents (so garcia finds María García).",
		'Set active_only: "true" to leave out the archived principals.',
		"Set sponsor_id to get only the agents that this person sponsors.",
		'With query, order: "match" puts the best matches first: an address or a word of the name that starts with the query. That order has one page: next_cursor is null, and a cursor is refused.',
		`A page has ${DIRECTORY_LIMITS.defaultPageSize} principals, or limit, at most ${DIRECTORY_LIMITS.pageSize}. Pass next_cursor as cursor to get the next page.`,
	].join(" "),
	http: { method: "GET", path: "/api/v1/directory/principals" },
	scopes: ["directory.read"],
	callers: ["human", "agent", "service"],
	annotations: READ,
	input: z.strictObject({
		query: z.string().trim().min(1).max(DIRECTORY_LIMITS.queryChars).optional(),
		kind: z.enum(["human", "agent", "service"]).optional(),
		active_only: z.enum(["true", "false"]).optional(),
		sponsor_id: PrincipalId.optional(),
		order: z.enum(["name", "match"]).optional(),
		// A cursor holds a display name, which NFC can make three times as long.
		cursor: z.string().max(2000).optional(),
		limit: z.coerce.number().int().min(1).max(DIRECTORY_LIMITS.pageSize).optional(),
	}),
	output: z.object({ principals: z.array(DirectoryEntry), next_cursor: z.string().nullable() }),
	errors: [],
});

/**
 * A list as one text, with a comma between its entries: at least 1 entry, and at most
 * `DIRECTORY_LIMITS.lookupSize`. The input of a GET has only scalars, and no id and no handle has a comma.
 * `entry` is the pattern of one entry. A space can go around a comma.
 */
function commaList(entry: string, message: string) {
	const more = DIRECTORY_LIMITS.lookupSize - 1;
	return z
		.string()
		.max(DIRECTORY_LIMITS.lookupChars)
		.regex(new RegExp(`^\\s*${entry}(?:\\s*,\\s*${entry}){0,${more}}\\s*$`), message);
}

/** The entries of a list with commas (the `ids` and the `handles` of `directory.get_principals`). */
export function commaListEntries(text: string | undefined): string[] {
	return (text ?? "").split(",").flatMap((entry) => entry.trim() || []);
}

export const getPrincipals = defineOperation({
	name: "directory.get_principals",
	summary: "Get people and agents by id, or by the handle of a mention in Chat",
	description: [
		"Returns the principal of each id in ids, with the fields of directory.list_principals.",
		'ids and handles are each one text, with a comma between the entries, for example ids: "prn_…,prn_…" and handles: "ada,bot".',
		'Set handles to find who a mention in Chat names. A handle is the text after the "@": the handle of a principal, a full address or a name alias (a first name, or a full name without spaces, of one principal only).',
		"mentions has the principal of each handle that names one, with the rules of a Chat message. principals has those principals too.",
		"An id or a handle of no principal, and a deleted principal, give no entry.",
		`One call takes at most ${DIRECTORY_LIMITS.lookupSize} ids and ${DIRECTORY_LIMITS.lookupSize} handles.`,
	].join(" "),
	http: { method: "GET", path: "/api/v1/directory/lookup" },
	scopes: ["directory.read"],
	callers: ["human", "agent", "service"],
	annotations: READ,
	input: z
		.strictObject({
			ids: commaList(
				`prn_${ID_CHARS}`,
				`must be at most ${DIRECTORY_LIMITS.lookupSize} ids that start with prn_, with a comma between them`,
			).optional(),
			// The text after the "@" of a mention: a handle, a full address or a name alias, in each letter case.
			handles: commaList(
				`[^,\\s]{1,${DIRECTORY_LIMITS.handleChars}}`,
				`must be at most ${DIRECTORY_LIMITS.lookupSize} handles, with a comma between them`,
			).optional(),
		})
		.refine((input) => input.ids !== undefined || input.handles !== undefined, "set ids, handles, or the two"),
	output: z.object({
		/** The principals of the ids and of the mentions, each one time: first in the order of ids. */
		principals: z.array(DirectoryEntry),
		/** The principal that each handle names, in the order of handles. A handle of no principal is not here. */
		mentions: z.array(z.object({ handle: z.string(), principal_id: z.string() })),
	}),
	errors: [],
});

export const createPrincipal = defineOperation({
	name: "directory.create_principal",
	summary: "Create a person or an agent, with a mailbox",
	description: [
		"Owners and admins only. Creates a human or an agent with an address on one of the mail domains of the deployment.",
		"For a human, send a first password, or leave it out to get an invite link (invite) instead. Give the password or the link to the person, who signs in with the address and the password. An agent has no password.",
		...INVITE_RULES,
		"A new person or agent gets no API token: a token is a second step. A person creates tokens in Settings after the sign-in. For an agent, an app connects with OAuth, or the sponsor, an owner or an admin creates a token with account.create_api_key and the principal_id of the agent.",
		"An agent gets a sponsor (the caller by default), the internal-only outbound policy, and each agent scope for its own mailbox, its own drive, its own calendar and the actions that have no mailbox, room or drive.",
		"A new agent reaches its own mailbox, its own drive and its own calendar. It reaches a team mailbox, a shared drive and a room when it is a member, as a person does, or when an owner or an admin opened one to each account of its kind. Its membership says what it can do there. Change a membership in the settings of that mailbox, drive or room. An API token and an OAuth connection of the agent only prove its identity.",
	].join(" "),
	http: { method: "POST", path: "/api/v1/directory/principals" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: false, openWorld: false },
	input: z
		.strictObject({
			kind: z.enum(["human", "agent"]),
			display_name: DisplayName,
			address: EmailAddress,
			org_role: z.enum(["admin", "member"]).optional(),
			sponsor_id: PrincipalId.optional(),
			/** The first password of a human. Without it, a human gets an invite link. An agent has none. */
			password: Password.optional(),
		})
		.refine((input) => input.kind !== "agent" || input.password === undefined, {
			message: "an agent has no password",
			path: ["password"],
		}),
	output: z.object({
		principal: Principal,
		/** The invite link of a human without a password. Null for a human with a password, and for an agent. */
		invite: Invite.nullable(),
	}),
	errors: ["conflict", "not_found"],
});

export const createInvite = defineOperation({
	name: "directory.create_invite",
	summary: "Make a new invite link for a person who has no password yet",
	description: [
		"Owners and admins only, with a credential that holds every human scope, because the link gives a sign-in. Nobody makes a link for the owner or for themselves.",
		"The person must have no password and no two-step verification, and must not be archived. For a person with a password, use account.set_password.",
		"A new link replaces the earlier link of the person: the earlier link stops.",
		...INVITE_RULES,
	].join(" "),
	http: { method: "POST", path: "/api/v1/directory/principals/{principal_id}/invite" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: false, openWorld: false },
	input: z.strictObject({ principal_id: PrincipalId }),
	output: z.object({ invite: Invite }),
	errors: ["conflict", "not_found"],
});

export const updateAgentPolicy = defineOperation({
	name: "directory.update_agent_policy",
	summary: "Change who an agent can send mail to and which hosts it can send requests to",
	description:
		"The sponsor of the agent, an owner or an admin only. For a service account, an owner or an admin only. An agent can never change its own policy. Mode allowlist needs at least one domain or address. The policy also limits the webhooks that the agent creates and the web addresses that the agent imports an image of a doc from: mode any allows each host, mode allowlist allows a host that is a domain in the list, and mode internal-only allows no webhook and no import. A change does not stop a webhook at once: the next POST checks the policy again. Delivery checks queued external mail again. A policy that no longer allows the address, or an archived agent, fails that delivery with no retry. Mail that already left stays sent.",
	http: { method: "POST", path: "/api/v1/directory/agents/{principal_id}/policy" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
	input: z
		.strictObject({
			principal_id: PrincipalId,
			mode: z.enum(["internal-only", "allowlist", "any"]),
			allowlist: z.array(AllowlistEntry).max(DIRECTORY_LIMITS.allowlistEntries).default([]),
		})
		.refine((input) => input.mode !== "allowlist" || input.allowlist.length > 0, "mode allowlist needs an allowlist"),
	output: z.object({ principal: Principal }),
	errors: ["not_found"],
});

export const updateAgentMailApproval = defineOperation({
	name: "directory.update_agent_mail_approval",
	summary: "Change the approval rule and the copy list of the mailbox of an agent or a service account",
	description: [
		"The sponsor of the agent, an owner or an admin only. For a service account, an owner or an admin only. An agent can never change its own rule.",
		"requires_approval true (the default of each agent and each service account): each message that the agent sends from its own mailbox waits as a pending draft for the approval of a person, also a message to a recipient in this deployment. A message to only the address of the mailbox itself does not wait. See mail.send.",
		`approved_recipients replaces the list of the addresses that the agent can mail from its own mailbox with no approval, at most ${MAIL_APPROVAL_LIMITS.approvedRecipients}. A message goes out with no approval only when each of its recipients is in the list. The action approve_always of mail.approve_draft adds to the list.`,
		`auto_cc replaces the list of the people who get a copy of each message that the agent sends from its own mailbox with no approval, at most ${MAIL_APPROVAL_LIMITS.autoCc}. Each id must be a person of this organization who is not archived. mail.send adds their addresses to Cc, where each recipient sees them. A message that a person approved gets no copy.`,
		"Send only the fields to change. The outbound policy of the agent (directory.update_agent_policy) still applies to each message. The rule is for the own mailbox of the agent: in a team mailbox and in the mailbox of a person, the membership or the grant has its own rule.",
	].join(" "),
	http: { method: "POST", path: "/api/v1/directory/agents/{principal_id}/mail-approval" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
	input: z
		.strictObject({
			principal_id: PrincipalId,
			requires_approval: z.boolean().optional(),
			approved_recipients: ApprovedRecipients.optional(),
			auto_cc: z
				.array(PrincipalId)
				.max(MAIL_APPROVAL_LIMITS.autoCc)
				.refine((ids) => new Set(ids).size === ids.length, "must not name a person two times")
				.optional(),
		})
		.refine(
			(input) =>
				input.requires_approval !== undefined || input.approved_recipients !== undefined || input.auto_cc !== undefined,
			"name a field to change",
		),
	output: z.object({ principal: Principal }),
	errors: ["not_found", "invalid"],
});

export const updateAgentSuggestions = defineOperation({
	name: "directory.update_agent_suggestions",
	summary: "Let an agent or a service account accept suggestions in docs, or stop it",
	description:
		"The sponsor of the agent, an owner or an admin only. For a service account, an owner or an admin only. An agent can never change its own setting. on lets the agent accept suggestions in each doc that it can edit, also its own suggestions. off refuses each accept. default uses the default of the organization (comments.get_settings). The setting gives no access to a doc, and an agent can never accept a suggestion in a public doc. An agent with the editor role can still change the text with docs.edit. To make each change wait for a person, give the agent the commenter role.",
	http: { method: "POST", path: "/api/v1/directory/agents/{principal_id}/suggestions" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
	input: z.strictObject({ principal_id: PrincipalId, accept: AgentSuggestions.shape.setting }),
	output: z.object({ principal: Principal }),
	errors: ["not_found"],
});

/** The rules of the operations that archive or delete a principal. */
const REMOVE_RULES =
	"Owners and admins only, with a credential that holds every human scope. Nobody can archive or delete the owner or themselves.";

export const updatePrincipal = defineOperation({
	name: "directory.update_principal",
	summary: "Change the name, the role, the sponsor or the description of a person, an agent or a service account",
	description: [
		"Owners and admins only. Only the owner can change the owner, and only the name. Nobody can change their own role.",
		"Send only the fields to change. org_role is for a person: admin or member. sponsor_id is for an agent or a service account: a person who is not archived.",
		"description is for a service account only. An empty text removes the description.",
		"A change of role needs a credential that holds every human scope, because an admin can create people.",
	].join(" "),
	http: { method: "POST", path: "/api/v1/directory/principals/{principal_id}" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
	input: z
		.strictObject({
			principal_id: PrincipalId,
			display_name: DisplayName.optional(),
			org_role: z.enum(["admin", "member"]).optional(),
			sponsor_id: PrincipalId.optional(),
			description: Description.optional(),
		})
		.refine(
			(input) =>
				input.display_name !== undefined ||
				input.org_role !== undefined ||
				input.sponsor_id !== undefined ||
				input.description !== undefined,
			"send display_name, org_role, sponsor_id or description",
		),
	output: z.object({ principal: Principal }),
	errors: ["not_found", "conflict"],
});

export const archivePrincipal = defineOperation({
	name: "directory.archive_principal",
	summary: "Archive a person, an agent or a service account",
	description: [
		REMOVE_RULES,
		"An archived principal cannot sign in, and its API tokens and OAuth connections stop working. Its sessions end.",
		"Its mail, drive and chat stay, and mail to its address still arrives. directory.restore_principal undoes it.",
		"A person who sponsors an agent or a service account that is not archived cannot be archived: give it a different sponsor, or archive it, first.",
	].join(" "),
	http: { method: "POST", path: "/api/v1/directory/principals/{principal_id}/archive" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
	input: z.strictObject({ principal_id: PrincipalId }),
	output: z.object({ principal: Principal }),
	errors: ["not_found", "conflict"],
});

export const restorePrincipal = defineOperation({
	name: "directory.restore_principal",
	summary: "Restore an archived person, agent or service account",
	description: [
		"Owners and admins only, with a credential that holds every human scope.",
		"The principal can sign in again, and its API tokens and OAuth connections work again. Its old sessions do not come back.",
		"An agent or a service account whose sponsor is archived cannot be restored: give it a different sponsor first.",
	].join(" "),
	http: { method: "POST", path: "/api/v1/directory/principals/{principal_id}/restore" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
	input: z.strictObject({ principal_id: PrincipalId }),
	output: z.object({ principal: Principal }),
	errors: ["not_found", "conflict"],
});

export const deletePrincipal = defineOperation({
	name: "directory.delete_principal",
	summary: "Delete a person, an agent or a service account",
	description: [
		REMOVE_RULES,
		"Only the owner can undo it, with backups.undelete_principal (the asterra CLI). The principal leaves the directory and each team mailbox, and its credentials stop.",
		"Its address becomes free, and mail to it is refused. Its mailbox and drive stay in storage, and nobody can open them until an undelete. Its chat messages stay in their rooms.",
		"A person who sponsors an agent or a service account cannot be deleted: give it a different sponsor first, or delete it.",
	].join(" "),
	http: { method: "DELETE", path: "/api/v1/directory/principals/{principal_id}" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: true, idempotent: false, openWorld: false },
	input: z.strictObject({ principal_id: PrincipalId }),
	output: z.object({ principal_id: z.string() }),
	errors: ["not_found", "conflict"],
});

export const listApiKeys = defineOperation({
	name: "account.list_api_keys",
	summary: "List API tokens",
	description:
		"Lists the API tokens of a principal: yourself by default, or an agent that you sponsor. Owners and admins can list the tokens of anyone except the owner, and they alone list the tokens of a service account.",
	http: { method: "GET", path: "/api/v1/account/api-keys" },
	scopes: ["account.keys"],
	callers: ["human"],
	annotations: READ,
	input: z.strictObject({ principal_id: PrincipalId.optional() }),
	output: z.object({ api_keys: z.array(ApiKey) }),
	errors: ["not_found"],
});

export const createApiKey = defineOperation({
	name: "account.create_api_key",
	summary: "Create an API token",
	description: [
		"Creates an API token for yourself, or for an agent that you sponsor. Owners and admins can create a token for anyone except the owner, and they alone create the tokens of a service account.",
		"scopes is necessary for a token of a person. The secret is shown only once.",
		"Only the person creates a token of the person with mail.share or calendar.share: these scopes give other people and agents access to the mailbox or the calendar of the person.",
		"Do not send scopes for a token of an agent or a service account: the token only proves the identity. The memberships of the agent and its account scopes decide what it can do. The credential of the call must hold each account scope of the agent.",
		`Set expires_in_days (1 to ${API_KEY_LIMITS.maxDays}), or expires_at for a custom end, to make the token stop at that time. Without them, the token has no end.`,
	].join(" "),
	http: { method: "POST", path: "/api/v1/account/api-keys" },
	scopes: ["account.keys"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: false, openWorld: false },
	input: z
		.strictObject({
			principal_id: PrincipalId.optional(),
			label: z.string().trim().min(1).max(API_KEY_LIMITS.labelChars),
			description: Description.optional(),
			/** The scopes of a token of a person. Not for a token of an agent or a service account. */
			scopes: z.array(ScopeName).min(1).optional(),
			/** The lifetime of the token in days, from now. */
			expires_in_days: z.number().int().min(1).max(API_KEY_LIMITS.maxDays).optional(),
			/** A custom end of the token. */
			expires_at: Timestamp.optional(),
		})
		.refine((input) => input.expires_in_days === undefined || input.expires_at === undefined, {
			message: "send expires_in_days or expires_at, not both",
			path: ["expires_at"],
		}),
	output: z.object({ api_key: CreatedApiKey }),
	errors: ["not_found"],
});

export const revokeApiKey = defineOperation({
	name: "account.revoke_api_key",
	summary: "Revoke an API token",
	description:
		"Revokes an API token at once, also a token of a service account. The same principals that can create a token can revoke it.",
	http: { method: "POST", path: "/api/v1/account/api-keys/{key_id}/revoke" },
	scopes: ["account.keys"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
	input: z.strictObject({ key_id: prefixedId("key") }),
	output: z.object({ revoked: z.boolean() }),
	errors: ["not_found"],
});

export const rotateApiKey = defineOperation({
	name: "account.rotate_api_key",
	summary: "Give an API token a new secret",
	description: [
		"Gives the token a new secret and returns it once. The token keeps its id, label, scopes and end.",
		`The old secret works for overlap_minutes more (default ${API_KEY_LIMITS.rotationOverlapMinutes.default}, at most ${API_KEY_LIMITS.rotationOverlapMinutes.max}; 0 stops it at once), so a script can change to the new secret first.`,
		"A token has one rotation at a time: a rotation while the old secret still works gets conflict. account.end_api_key_rotation stops the old secret before its time.",
		"The same principals that can revoke a token can rotate it, and the credential of the call must hold each scope of the token (for a token of an agent or a service account: each scope of the agent). Only the person rotates a token of the person that holds mail.share or calendar.share. A revoked or expired token cannot rotate.",
	].join(" "),
	http: { method: "POST", path: "/api/v1/account/api-keys/{key_id}/rotate" },
	scopes: ["account.keys"],
	callers: ["human"],
	// The old secret stops, at once with overlap_minutes 0, as a revoke stops a token.
	annotations: { readOnly: false, destructive: true, idempotent: false, openWorld: false },
	input: z.strictObject({
		key_id: prefixedId("key"),
		overlap_minutes: z.number().int().min(0).max(API_KEY_LIMITS.rotationOverlapMinutes.max).optional(),
	}),
	output: z.object({ api_key: CreatedApiKey }),
	errors: ["not_found", "conflict"],
});

export const endApiKeyRotation = defineOperation({
	name: "account.end_api_key_rotation",
	summary: "Stop the old secret of an API token",
	description:
		"Stops the secret that the last rotation replaced, before the end of its overlap. The current secret keeps working. A token without an old secret does not change. The same principals that can revoke a token can call it.",
	http: { method: "POST", path: "/api/v1/account/api-keys/{key_id}/rotate/end" },
	scopes: ["account.keys"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
	input: z.strictObject({ key_id: prefixedId("key") }),
	output: z.object({ api_key: ApiKey }),
	errors: ["not_found"],
});

/** A credential that holds every human scope can call these, because a sign-in gives every human scope. */
const FULL_CREDENTIAL =
	"The credential must hold every human scope, because a sign-in gives a session with every human scope.";

/** A browser session proves the password again before it changes its own second step. */
const CURRENT_PASSWORD =
	"A browser session that changes its own two-step verification must also send current_password, when the person has a password. An API token does not need it.";

/** The password that the person signs in with now. Wrong guesses count toward the sign-in lock. */
const CurrentPassword = z.string().min(1).max(PASSWORD_MAX_LENGTH).optional();

export const setPassword = defineOperation({
	name: "account.set_password",
	summary: "Set the password of a person",
	description: [
		"Sets the password that a human signs in with: yourself by default.",
		"Owners and admins can set it for anyone except the owner.",
		FULL_CREDENTIAL,
		"A browser session does not need the current password.",
		"The change ends the other browser sessions of that person and clears a sign-in lock. The passkeys of the person stay: account.remove_passkey removes one.",
	].join(" "),
	http: { method: "POST", path: "/api/v1/account/password" },
	scopes: ["account.keys"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
	input: z.strictObject({
		principal_id: PrincipalId.optional(),
		password: Password,
	}),
	output: z.object({ principal_id: z.string() }),
	errors: ["not_found"],
});

export const createTotpSecret = defineOperation({
	name: "account.create_totp_secret",
	summary: "Start to set up two-step verification",
	description: [
		"Makes a new TOTP secret for yourself and returns it once, with an otpauth URI for an authenticator app.",
		"Sign-in does not change until account.enable_totp gets a correct code for this secret.",
		"A new call replaces a secret that waits for a code.",
		FULL_CREDENTIAL,
	].join(" "),
	http: { method: "POST", path: "/api/v1/account/totp/secret" },
	scopes: ["account.keys"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: false, openWorld: false },
	input: z.strictObject({}),
	output: z.object({
		/** The base32 secret, for an app that cannot read the URI. */
		secret: z.string(),
		/** `otpauth://totp/...`: show it as a QR code. */
		otpauth_uri: z.string(),
	}),
	errors: [],
});

export const enableTotp = defineOperation({
	name: "account.enable_totp",
	summary: "Turn on two-step verification",
	description: [
		"Checks a code from the authenticator app against the secret from account.create_totp_secret.",
		"A correct code turns on two-step verification: each sign-in with the password then needs a code.",
		"It also ends your other browser sessions. A wrong code changes nothing.",
		FULL_CREDENTIAL,
		CURRENT_PASSWORD,
	].join(" "),
	http: { method: "POST", path: "/api/v1/account/totp/enable" },
	scopes: ["account.keys"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: false, openWorld: false },
	input: z.strictObject({ code: TotpCode, current_password: CurrentPassword }),
	output: z.object({ totp_enabled: z.boolean() }),
	errors: ["conflict"],
});

export const disableTotp = defineOperation({
	name: "account.disable_totp",
	summary: "Turn off two-step verification",
	description: [
		"Turns off two-step verification for a human: yourself by default.",
		"Owners and admins can turn it off for anyone except the owner, for example after a person loses a phone.",
		FULL_CREDENTIAL,
		CURRENT_PASSWORD,
	].join(" "),
	http: { method: "POST", path: "/api/v1/account/totp/disable" },
	scopes: ["account.keys"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
	input: z.strictObject({ principal_id: PrincipalId.optional(), current_password: CurrentPassword }),
	output: z.object({ principal_id: z.string(), totp_enabled: z.boolean() }),
	errors: ["not_found"],
});

export const SERVICE_ACTIVITY_LIMITS = {
	/** The entries of one page of `directory.list_service_account_activity`, at most. */
	pageSize: 200,
	/** The entries of a page when the call gives no limit. */
	defaultPageSize: 50,
	/**
	 * The calls that the log of one service account keeps, at most. The oldest go first. This limit does not
	 * remove an entry of an owner or an admin (surface `admin`). Only the days limit removes it.
	 */
	entries: 10_000,
	/**
	 * The membership changes by members (surface `member`) that the log keeps, at most. The oldest go first.
	 * A member can repeat a change, so this cap keeps those entries from the place of the calls and of the
	 * changes by owners and admins.
	 */
	memberChanges: 1_000,
	/** The days that the log keeps an entry. */
	days: 90,
} as const;

export const AGENT_ACCESS_LIMITS = {
	/** The chat rooms of `directory.get_member_access`, at most. */
	rooms: 200,
	/** The Drive items that others shared directly with an agent or a service account, at most. */
	sharedItems: 200,
} as const;

/** One call of a service account, or one change that an owner or an admin made to it. */
export const ServiceActivityEntry = z.object({
	id: z.string(),
	at: Timestamp,
	/** The operation, such as `mail.send`. */
	operation: z.string(),
	/** `ok`: the call worked. `denied`: a scope, a role or a policy refused it. `error`: it failed for a different reason. */
	result: z.enum(["ok", "denied", "error"]),
	/** The error code of a call that did not work. */
	code: z.string().nullable(),
	/**
	 * `rest` and `mcp`: a call of the service account. `admin`: a change by an owner or an admin to the
	 * account, its tokens or its memberships. `member`: a membership change by a member or an agent, for
	 * example a room that it adds the account to, or an item that it shares with the account. `system`: a
	 * step of Asterra itself, such as the notice before a token ends.
	 */
	surface: z.enum(["rest", "mcp", "admin", "member", "system"]),
	/** The token of the call, or the token that the change was about. */
	key_id: z.string().nullable(),
	/** Who made the call or the change. */
	actor_id: z.string(),
	/** The mailbox, drive, room or principal of the call, when its input names one. */
	resource_id: z.string().nullable(),
	request_id: z.string().nullable(),
});
export type ServiceActivityEntry = z.infer<typeof ServiceActivityEntry>;

const SERVICE_ACCOUNT_RULES =
	"Owners and admins only. A service account gives a script or a system access through the API, with tokens that owners and admins manage.";

export const createServiceAccount = defineOperation({
	name: "directory.create_service_account",
	summary: "Create a service account",
	description: [
		SERVICE_ACCOUNT_RULES,
		"Creates a service account with an address on one of the mail domains of the deployment, so it has a mailbox, a drive and chat, as an agent has.",
		"It gets a sponsor (the caller by default), the internal-only outbound policy, each service account scope for its own mailbox, its own drive, its own calendar and the actions that have no mailbox, room or drive, and no API token.",
		"Create its tokens in a second step, with account.create_api_key and the principal_id of the account. A token only proves the identity of the account.",
		"A new account reaches its own mailbox, its own drive and its own calendar. It reaches a team mailbox, a shared drive and a room when it is a member, as a person does, or when an owner or an admin opened one to each account of its kind. Its membership says what it can do there. Change a membership in the settings of that mailbox, drive or room.",
	].join(" "),
	http: { method: "POST", path: "/api/v1/directory/service-accounts" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: false, openWorld: false },
	input: z.strictObject({
		display_name: DisplayName,
		address: EmailAddress,
		description: Description.optional(),
		/** The accountable person. The caller by default. */
		sponsor_id: PrincipalId.optional(),
	}),
	output: z.object({ principal: Principal }),
	errors: ["conflict", "not_found"],
});

/** Who reads the access of an agent and of a service account. */
const AGENT_ACCESS_RULES =
	"The sponsor of an agent, an owner or an admin. For a service account, an owner or an admin only.";

export const listServiceAccountActivity = defineOperation({
	name: "directory.list_service_account_activity",
	summary: "Read the activity log of a service account",
	description: [
		SERVICE_ACCOUNT_RULES,
		"Returns the calls of the service account through REST and MCP, and the changes that owners and admins made to it and to its tokens, with the newest first.",
		"Set key_id to get only the entries of one token.",
		`The log keeps ${SERVICE_ACTIVITY_LIMITS.entries} entries and ${SERVICE_ACTIVITY_LIMITS.days} days, at most.`,
		`A page has ${SERVICE_ACTIVITY_LIMITS.defaultPageSize} entries, or limit, at most ${SERVICE_ACTIVITY_LIMITS.pageSize}. Pass next_cursor as cursor to get the next page.`,
	].join(" "),
	http: { method: "GET", path: "/api/v1/directory/service-accounts/{principal_id}/activity" },
	scopes: ["directory.read"],
	callers: ["human"],
	auditDenied: true,
	annotations: READ,
	input: z.strictObject({
		principal_id: PrincipalId,
		key_id: prefixedId("key").optional(),
		cursor: z.string().max(100).optional(),
		limit: z.coerce.number().int().min(1).max(SERVICE_ACTIVITY_LIMITS.pageSize).optional(),
	}),
	output: z.object({ entries: z.array(ServiceActivityEntry), next_cursor: z.string().nullable() }),
	errors: ["not_found"],
});

/** What a member can reach and do: the answer of `directory.get_member_access` and `directory.get_agent_access`. */
const MemberAccess = z.object({
	principal_id: z.string(),
	/** The kind of the member: `service` for a service account. */
	kind: z.enum(["human", "agent", "service"]),
	// `scopes` is what the member can do in the mailbox: of `MAILBOX_MEMBER_SCOPES`.
	team_mailboxes: z.array(
		z.object({ id: z.string(), display_name: z.string(), address: z.string(), scopes: z.array(z.string()) }),
	),
	/**
	 * The mailboxes of people who let an agent or a service account use them (`mail.set_delegate`), with the
	 * scopes of each grant. `id` is the id of the person. Empty for a person: a grant between two people is
	 * private.
	 */
	delegated_mailboxes: z.array(
		z.object({ id: z.string(), display_name: z.string(), address: z.string(), scopes: z.array(z.string()) }),
	),
	shared_drives: z.array(z.object({ id: z.string(), name: z.string(), role: z.string() })),
	// `peer_name` is the name of the other member of a direct message. It is null for each other kind. For a
	// person, the list has the public rooms only.
	chat_rooms: z.array(
		z.object({
			id: z.string(),
			kind: z.string(),
			name: z.string().nullable(),
			peer_name: z.string().nullable(),
			role: z.string(),
		}),
	),
	chat_rooms_truncated: z.boolean(),
	/**
	 * The items that others shared directly with an agent or a service account in Drive, with its role, the newest
	 * share first. Empty for a person.
	 */
	drive_shared_items: z.array(
		z.object({ space_id: z.string(), item_id: z.string(), name: z.string(), kind: z.string(), role: z.string() }),
	),
	drive_shared_items_truncated: z.boolean(),
	/**
	 * The API tokens of an agent or a service account that work now: not revoked and not expired. A token only proves
	 * the identity of the account. Empty for a person: each token of a person has its own scopes.
	 */
	tokens: z.array(z.object({ key_id: z.string(), label: z.string(), expires_at: Timestamp.nullable() })),
	/**
	 * The account scopes of an agent or a service account: for its own mailbox, its own drive, its own calendar and the actions that
	 * have no mailbox, room or drive. They never change after the account is created. Empty for a person: a
	 * person can do each thing in the own mailbox and the own drive of the person.
	 */
	scopes: z.array(z.string()),
});

/** The text of the access operations about the memberships, the limits and what the call changes. */
const ACCESS_TEXT = [
	"Returns the team mailboxes, the shared drives and the chat rooms that the member is a member of, with its role, and the Drive items that others shared directly with it, with its role.",
	"Each membership and share decides what the member can do there. Change it in the settings of that mailbox, drive or room, or in the sharing of the item. This call changes nothing.",
	"For an agent or a service account, scopes has its account scopes, tokens has its live API tokens, and delegated_mailboxes has the mailboxes of the people who let it use them. Only the owner of such a mailbox changes that grant, with mail.set_delegate. For a person, the three are empty.",
	"For a person, the answer shows only what an owner or an admin can see in a different place: the team mailboxes, the shared drives and the public rooms. It does not show the private rooms, the direct messages or the items that others shared directly with the person.",
	`chat_rooms has at most ${AGENT_ACCESS_LIMITS.rooms} rooms, and drive_shared_items at most ${AGENT_ACCESS_LIMITS.sharedItems} items, the newest share first. The matching _truncated field is true when the member has more.`,
];

export const getMemberAccess = defineOperation({
	name: "directory.get_member_access",
	summary: "Show what a person, an agent or a service account can reach and do",
	description: [
		"For a person: owners and admins only. For an agent: its sponsor, an owner or an admin. For a service account: owners and admins only.",
		...ACCESS_TEXT,
	].join(" "),
	http: { method: "GET", path: "/api/v1/directory/members/{principal_id}/access" },
	scopes: ["directory.read"],
	callers: ["human"],
	auditDenied: true,
	annotations: READ,
	input: z.strictObject({ principal_id: PrincipalId }),
	output: MemberAccess,
	errors: ["not_found"],
});

export const getAgentAccess = defineOperation({
	name: "directory.get_agent_access",
	summary: "Show what an agent or a service account can reach and do",
	description: [
		AGENT_ACCESS_RULES,
		"The same answer as directory.get_member_access, for an agent or a service account only: a person gets not_found.",
		...ACCESS_TEXT,
	].join(" "),
	http: { method: "GET", path: "/api/v1/directory/agents/{principal_id}/access" },
	scopes: ["directory.read"],
	callers: ["human"],
	auditDenied: true,
	annotations: READ,
	input: z.strictObject({ principal_id: PrincipalId }),
	output: MemberAccess,
	errors: ["not_found"],
});

/** The session settings of the organization. */
export const SessionSettings = z.object({
	/** The absolute limit of a browser session, in days from the sign-in. Null for no limit. */
	max_days: z.number().int().nullable(),
});
export type SessionSettings = z.infer<typeof SessionSettings>;

const SESSION_LIMIT_TEXT = `A browser session ends after ${SESSION_LIMITS.idleDays} days without use, and each use moves that end. max_days is the absolute limit: a session ends this number of days after the sign-in, also when the person uses it each day. null gives no absolute limit. The settings apply to browser sessions only, not to API tokens or OAuth connections.`;

export const getSessionSettings = defineOperation({
	name: "directory.get_session_settings",
	summary: "Get the session settings of the organization",
	description: `Returns the session settings of the organization. ${SESSION_LIMIT_TEXT} Each person can read them. Only an owner or an admin changes them, with directory.update_session_settings.`,
	http: { method: "GET", path: "/api/v1/directory/session-settings" },
	scopes: ["directory.read"],
	callers: ["human"],
	annotations: READ,
	input: z.strictObject({}),
	output: SessionSettings,
	errors: [],
});

export const updateSessionSettings = defineOperation({
	name: "directory.update_session_settings",
	summary: "Change the session settings of the organization",
	description: `Owners and admins only. ${FULL_CREDENTIAL} Changes the session settings of the organization and returns them. ${SESSION_LIMIT_TEXT} A lower limit applies at once: each session that is older than the limit ends, also the session that makes the change.`,
	http: { method: "POST", path: "/api/v1/directory/session-settings" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
	input: z.strictObject({
		max_days: z
			.number()
			.int()
			.min(1)
			.max(SESSION_LIMITS.maxDaysMax)
			.nullable()
			.describe(`The absolute limit in days, from 1 to ${SESSION_LIMITS.maxDaysMax}, or null for no limit.`),
	}),
	output: SessionSettings,
	errors: [],
});

/** The offline setting of the organization. */
export const OfflineSettings = z.object({
	/** "off": no device keeps a copy. "app": a person can turn on offline mode in the Asterra app. */
	offline: z.enum(["off", "app"]),
});
export type OfflineSettings = z.infer<typeof OfflineSettings>;

const OFFLINE_TEXT =
	'offline is "off" or "app". With "app", each person can turn on offline mode for a workspace on a device in the Asterra app: the app then keeps the web app and an encrypted copy of some data on that device, and opens with no network. A browser never keeps a copy. "off" is the default. When it changes to "off", each device deletes its copy at its next contact with the server.';

export const getOfflineSettings = defineOperation({
	name: "directory.get_offline_settings",
	summary: "Get the offline setting of the organization",
	description: `Returns the offline setting of the organization. ${OFFLINE_TEXT} Each person can read it. Only an owner or an admin changes it, with directory.update_offline_settings.`,
	http: { method: "GET", path: "/api/v1/directory/offline-settings" },
	scopes: ["directory.read"],
	callers: ["human"],
	annotations: READ,
	input: z.strictObject({}),
	output: OfflineSettings,
	errors: [],
});

export const updateOfflineSettings = defineOperation({
	name: "directory.update_offline_settings",
	summary: "Change the offline setting of the organization",
	description: `Owners and admins only. ${FULL_CREDENTIAL} Changes the offline setting of the organization and returns it. ${OFFLINE_TEXT}`,
	http: { method: "POST", path: "/api/v1/directory/offline-settings" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
	input: z.strictObject({
		offline: OfflineSettings.shape.offline.describe('"off" (the default) or "app".'),
	}),
	output: OfflineSettings,
	errors: [],
});

const SERVICES_TEXT =
	"The services are mail, calendar, chat, meet and drive. Docs and Sheets are part of drive. Each service is on by default. While a service is off, each of its operations gives the error service_disabled, its tools are not in the tool list of MCP, and the web app does not show it. Its data stays, and it shows again when the service is on again.";

export const getServiceSettings = defineOperation({
	name: "directory.get_service_settings",
	summary: "Get the services of the organization",
	description: `Returns the core services of the organization, and if each one is on. ${SERVICES_TEXT} Each person can read it. An agent reads the services that are on in account.whoami. Only an owner or an admin changes it, with directory.update_service_settings.`,
	http: { method: "GET", path: "/api/v1/directory/service-settings" },
	scopes: ["directory.read"],
	callers: ["human"],
	annotations: READ,
	input: z.strictObject({}),
	output: ServiceSettings,
	errors: [],
});

export const updateServiceSettings = defineOperation({
	name: "directory.update_service_settings",
	summary: "Turn the services of the organization on or off",
	description: `Owners and admins only. ${FULL_CREDENTIAL} Turns on or off each service that the input names, and returns all the services. A service that the input does not name stays as it is. ${SERVICES_TEXT} While mail is off, Asterra refuses inbound mail, so the sender gets a bounce. While chat is off, scheduled messages and reminders wait. While calendar is off, reminders do not fire.`,
	http: { method: "POST", path: "/api/v1/directory/service-settings" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
	input: z
		.strictObject(ServiceSettings.partial().shape)
		.refine((input) => Object.values(input).some((on) => on !== undefined), "Name at least one service."),
	output: ServiceSettings,
	errors: [],
});

/** The sign-in settings of the organization. */
export const SignInSettings = z.object({
	passkey_starts_per_minute: z
		.number()
		.int()
		.min(PASSKEY_LIMITS.startsPerMinute.min)
		.max(PASSKEY_LIMITS.startsPerMinute.max)
		.describe(
			`The passkey sign-ins that one network can start in one minute, from ${PASSKEY_LIMITS.startsPerMinute.min} to ${PASSKEY_LIMITS.startsPerMinute.max}.`,
		),
});
export type SignInSettings = z.infer<typeof SignInSettings>;

const SIGN_IN_SETTINGS_TEXT = `passkey_starts_per_minute is the number of passkey sign-ins that one network (one IPv4 address, or one /64 of IPv6) can start in one minute. ${PASSKEY_LIMITS.startsPerMinute.default} is the default. More get rate_limited. The people of one office often share one address. The count is approximate, and it does not include a sign-in with a password.`;

export const getSignInSettings = defineOperation({
	name: "directory.get_sign_in_settings",
	summary: "Get the sign-in settings of the organization",
	description: `Owners and admins only. Returns the sign-in settings of the organization. ${SIGN_IN_SETTINGS_TEXT}`,
	http: { method: "GET", path: "/api/v1/directory/sign-in-settings" },
	scopes: ["directory.read"],
	callers: ["human"],
	annotations: READ,
	input: z.strictObject({}),
	output: SignInSettings,
	errors: [],
});

export const updateSignInSettings = defineOperation({
	name: "directory.update_sign_in_settings",
	summary: "Change the sign-in settings of the organization",
	description: `Owners and admins only. ${FULL_CREDENTIAL} Changes the sign-in settings of the organization and returns them. The change applies at once. ${SIGN_IN_SETTINGS_TEXT}`,
	http: { method: "POST", path: "/api/v1/directory/sign-in-settings" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
	input: z.strictObject(SignInSettings.shape),
	output: SignInSettings,
	errors: [],
});

export const directoryOperations = {
	"account.whoami": whoami,
	"account.list_api_keys": listApiKeys,
	"account.create_api_key": createApiKey,
	"account.revoke_api_key": revokeApiKey,
	"account.rotate_api_key": rotateApiKey,
	"account.end_api_key_rotation": endApiKeyRotation,
	"account.set_password": setPassword,
	"account.create_totp_secret": createTotpSecret,
	"account.enable_totp": enableTotp,
	"account.disable_totp": disableTotp,
	"directory.list_principals": listPrincipals,
	"directory.get_principals": getPrincipals,
	"directory.create_principal": createPrincipal,
	"directory.create_invite": createInvite,
	"directory.update_agent_policy": updateAgentPolicy,
	"directory.update_agent_mail_approval": updateAgentMailApproval,
	"directory.update_agent_suggestions": updateAgentSuggestions,
	"directory.update_principal": updatePrincipal,
	"directory.archive_principal": archivePrincipal,
	"directory.restore_principal": restorePrincipal,
	"directory.delete_principal": deletePrincipal,
	"directory.create_service_account": createServiceAccount,
	"directory.list_service_account_activity": listServiceAccountActivity,
	"directory.get_member_access": getMemberAccess,
	"directory.get_agent_access": getAgentAccess,
	"directory.get_session_settings": getSessionSettings,
	"directory.update_session_settings": updateSessionSettings,
	"directory.get_offline_settings": getOfflineSettings,
	"directory.update_offline_settings": updateOfflineSettings,
	"directory.get_service_settings": getServiceSettings,
	"directory.update_service_settings": updateServiceSettings,
	"directory.get_sign_in_settings": getSignInSettings,
	"directory.update_sign_in_settings": updateSignInSettings,
} as const;

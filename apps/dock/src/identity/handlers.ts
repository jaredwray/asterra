import {
	AGENT_SCOPES,
	ALL_SCOPES,
	API_KEY_LIMITS,
	commaListEntries,
	DIRECTORY_LIMITS,
	type DirectoryEntry,
	MAILBOX_ALIAS_LIMITS,
	mentionDirectory,
	mentionHandle,
	PASSKEY_ALGORITHMS,
	PASSKEY_LIMITS,
	type Passkey,
	type Scope,
	SERVICE_ACTIVITY_LIMITS,
	SERVICE_SCOPES,
	SERVICES,
	SIGN_IN_LOCK_MINUTES,
	searchFold,
	TEAM_MAILBOX_LIMITS,
} from "@asterra/contracts";
import { audit, decodeCursor, encodeCursor, type HandlerMap, log, OperationError } from "../platform/index.ts";
import {
	auditOk,
	canManageAgent,
	credentialOwner,
	grantableScopes,
	isAdmin,
	missingScopes,
	recordServiceChange,
	requireOwnShareKey,
} from "./access.ts";
import type { AuthContext, CallContext } from "./auth.ts";
import { insertInvite, inviteUrl, type NewInvite, newInvite, replaceInvite } from "./invites.ts";
import { updateAgentMailApproval } from "./mail-approval.ts";
import {
	addMailboxAlias,
	addressHolderText,
	assertAddressFree,
	canNameAddressHolder,
	listMailboxAliases,
	removeMailboxAlias,
} from "./mailbox-aliases.ts";
import { delegatedMailboxesOf } from "./mailbox-delegates.ts";
import { oauthHandlers } from "./oauth-handlers.ts";
import { readOfflineSettings, updateOfflineSettings } from "./offline.ts";
import { agentsAcceptFor, principalOutput, toApiKeyOutput, toPrincipalOutput } from "./output.ts";
import { readSignInSettings, updateSignInSettings } from "./passkey-limit.ts";
import {
	deletePasskey,
	insertPasskey,
	listPasskeys,
	newChallenge,
	passkeyHost,
	passkeyKind,
	passkeyOwner,
	renamePasskey,
	useChallenge,
} from "./passkeys.ts";
import { hashPassword } from "./password.ts";
import { endEventSockets } from "./principal.ts";
import { readServiceSettings, updateServiceSettings } from "./services.ts";
import { readSessionSettings, updateSessionSettings } from "./sessions.ts";
import { confirmPassword } from "./signin.ts";
import {
	addMailDomain,
	archivePrincipal,
	assertPrimaryAddress,
	countSponsoredAgents,
	createApiKey,
	createPrincipal,
	type DirectoryPosition,
	type DirectoryRecord,
	deletePrincipal,
	disableTotp,
	domainOf,
	enableTotp,
	endApiKeyRotation,
	getApiKey,
	getDirectoryRecords,
	getPrincipal,
	getPrincipals,
	keyExpired,
	listApiKeys,
	listPrincipalPage,
	liveApiKeys,
	mailDomains,
	mentionCandidates,
	type PrincipalRecord,
	pendingTotpSecret,
	removeMailDomain,
	restorePrincipal,
	revokeApiKey,
	rotateApiKey,
	setPassword,
	setPendingTotpSecret,
	unknownPrincipalIds,
	updateOutboundPolicy,
	updatePrincipal,
} from "./store.ts";
import { updateAgentSuggestions } from "./suggestions.ts";
import {
	addTeamMailboxMember,
	createTeamMailbox,
	getMailbox,
	getTeamMailbox,
	isTeamMailboxId,
	listTeamMailboxes,
	type MailboxRecord,
	removeTeamMailboxMember,
	renameTeamMailbox,
	setTeamMailboxAccess,
	type TeamMailboxRecord,
	teamMailboxScopes,
	teamMembershipsOf,
} from "./team-mailboxes.ts";
import { matchTotp, newTotpSecret, otpauthUri } from "./totp.ts";
import { PasskeyRefused, readClientData, verifyNewPasskey } from "./webauthn.ts";

type IdentityOperation =
	| "account.whoami"
	| "account.list_api_keys"
	| "account.create_api_key"
	| "account.revoke_api_key"
	| "account.rotate_api_key"
	| "account.end_api_key_rotation"
	| "account.set_password"
	| "account.create_totp_secret"
	| "account.enable_totp"
	| "account.disable_totp"
	| "account.list_passkeys"
	| "account.create_passkey_options"
	| "account.add_passkey"
	| "account.rename_passkey"
	| "account.remove_passkey"
	| "directory.list_principals"
	| "directory.get_principals"
	| "directory.create_principal"
	| "directory.create_invite"
	| "directory.get_session_settings"
	| "directory.update_session_settings"
	| "directory.get_offline_settings"
	| "directory.update_offline_settings"
	| "directory.get_service_settings"
	| "directory.update_service_settings"
	| "directory.get_sign_in_settings"
	| "directory.update_sign_in_settings"
	| "directory.list_mail_domains"
	| "directory.check_address"
	| "directory.add_mail_domain"
	| "directory.remove_mail_domain"
	| "directory.update_agent_policy"
	| "directory.update_agent_mail_approval"
	| "directory.update_agent_suggestions"
	| "directory.update_principal"
	| "directory.archive_principal"
	| "directory.restore_principal"
	| "directory.delete_principal"
	| "directory.list_team_mailboxes"
	| "directory.create_team_mailbox"
	| "directory.update_team_mailbox"
	| "directory.set_team_mailbox_access"
	| "directory.add_team_mailbox_member"
	| "directory.remove_team_mailbox_member"
	| "directory.list_mailbox_aliases"
	| "directory.add_mailbox_alias"
	| "directory.remove_mailbox_alias"
	| "directory.create_service_account"
	| "directory.list_service_account_activity"
	| "directory.get_member_access"
	| "directory.get_agent_access";

/**
 * The agent or the service account whose access the caller reads or changes: its sponsor, an owner or an
 * admin, and only an owner or an admin for a service account (`canManageAgent`). Throws `not_found` for a
 * principal that is not an agent, and `forbidden` for each other caller.
 */
async function agentToManage(call: CallContext, principalId: string, action: string): Promise<PrincipalRecord> {
	const target = await getPrincipal(call.env.DIRECTORY, principalId);
	if (target?.kind !== "agent") throw new OperationError("not_found", "No agent or service account has that id.");
	if (!canManageAgent(call.caller, target)) {
		throw new OperationError(
			"forbidden",
			target.service
				? `Only an owner or an admin can ${action} of a service account.`
				: `Only the sponsor of the agent, an owner or an admin can ${action} of the agent.`,
		);
	}
	return target;
}

/**
 * The member whose access the caller reads. A person: owners and admins only, because the memberships of a
 * person say what the person reads. A person does not read the own access here. An agent or a service account:
 * the rule of `agentToManage`. Throws `not_found` for a principal that is not in the directory, and `forbidden`
 * for each other caller.
 */
async function memberToRead(call: CallContext, principalId: string): Promise<PrincipalRecord> {
	const target = await getPrincipal(call.env.DIRECTORY, principalId);
	if (!target) throw new OperationError("not_found", "No member has that id.");
	if (target.kind === "agent") return agentToManage(call, principalId, "read the access");
	if (call.caller.kind !== "human" || !isAdmin(call.caller)) {
		throw new OperationError("forbidden", "Only an owner or an admin can read the access of a person.");
	}
	return target;
}

/**
 * The access of a member that the identity module holds: its team mailboxes, and for an agent or a service
 * account the mailboxes of the people who let it use them, its account scopes and its live API tokens. A person has no account scopes, and each token of a person
 * has its own scopes, so both lists are empty for a person. The composition root adds the shared drives, the
 * rooms and the items shared directly (`src/handlers.ts`).
 */
async function accessOf(call: CallContext, target: PrincipalRecord) {
	const agent = target.kind === "agent";
	const [mailboxes, delegated, keys] = await Promise.all([
		teamMembershipsOf(call.env.DIRECTORY, target.id),
		// A grant between two people is private. A grant to an agent says where the agent can act.
		agent ? delegatedMailboxesOf(call.env.DIRECTORY, target.id) : [],
		agent ? liveApiKeys(call.env.DIRECTORY, target.id) : [],
	]);
	return {
		principal_id: target.id,
		kind: target.service ? ("service" as const) : target.kind,
		team_mailboxes: mailboxes.map((mailbox) => ({
			id: mailbox.id,
			display_name: mailbox.display_name,
			address: mailbox.address,
			scopes: mailbox.scopes,
		})),
		delegated_mailboxes: delegated.map((mailbox) => ({
			id: mailbox.id,
			display_name: mailbox.display_name,
			address: mailbox.address,
			scopes: mailbox.scopes,
		})),
		shared_drives: [],
		chat_rooms: [],
		chat_rooms_truncated: false,
		drive_shared_items: [],
		drive_shared_items_truncated: false,
		tokens: keys.map((key) => ({ key_id: key.id, label: key.label, expires_at: key.expires_at })),
		scopes: agent ? target.agent_scopes : [],
	};
}

/**
 * The service account that an owner or an admin reads. Throws `forbidden` for each other caller, and
 * `not_found` for a principal that is not a service account.
 */
async function serviceAccountToRead(call: CallContext, principalId: string): Promise<PrincipalRecord> {
	if (!isAdmin(call.caller)) {
		throw new OperationError("forbidden", "Only owners and admins can read the details of a service account.");
	}
	const target = await getPrincipal(call.env.DIRECTORY, principalId);
	if (!target?.service) throw new OperationError("not_found", "No service account has that id.");
	return target;
}

/** The sponsor of a new agent or service account: a person who is not archived. */
async function liveSponsor(call: CallContext, sponsorId: string): Promise<PrincipalRecord> {
	const sponsor = await getPrincipal(call.env.DIRECTORY, sponsorId);
	if (!sponsor) throw new OperationError("not_found", "The sponsor does not exist.");
	if (sponsor.kind !== "human") throw new OperationError("invalid", "The sponsor must be a person.");
	if (sponsor.archived_at !== null) throw new OperationError("invalid", "The sponsor is archived.");
	return sponsor;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The end of a new token as an ISO time, or null for a token without an end. A custom end must be at least
 * `API_KEY_LIMITS.minSeconds` after now, and at most `API_KEY_LIMITS.maxDays` days after now.
 */
function keyExpiry(input: { expires_in_days?: number | undefined; expires_at?: string | undefined }): string | null {
	const now = Date.now();
	if (input.expires_in_days !== undefined) return new Date(now + input.expires_in_days * DAY_MS).toISOString();
	if (input.expires_at === undefined) return null;
	const end = Date.parse(input.expires_at);
	if (Number.isNaN(end) || end < now + API_KEY_LIMITS.minSeconds * 1000) {
		throw new OperationError("invalid", `expires_at must be at least ${API_KEY_LIMITS.minSeconds} seconds from now.`);
	}
	if (end > now + API_KEY_LIMITS.maxDays * DAY_MS) {
		throw new OperationError("invalid", `expires_at must be at most ${API_KEY_LIMITS.maxDays} days from now.`);
	}
	return new Date(end).toISOString();
}

/** True when the two lists have the same ids, in any order. */
function sameIds(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((id) => b.includes(id));
}

/** The text for the agents and service accounts that a person sponsors, for a refused archive or delete. */
function sponsoredText(name: string, count: number, action: "archive" | "delete"): string {
	const what = count === 1 ? "an agent or a service account" : `${count} agents or service accounts`;
	return `${name} sponsors ${what}. Give each one a different sponsor, or ${action} it, first.`;
}

/**
 * The principal that an owner or an admin changes, archives, restores or deletes. Only the owner manages
 * the owner, so an admin can never act on the owner. A deleted principal has no record.
 */
async function principalToManage(call: CallContext, principalId: string, action: string): Promise<PrincipalRecord> {
	if (!isAdmin(call.caller))
		throw new OperationError("forbidden", `Only owners and admins can ${action} people and agents.`);
	const target = await getPrincipal(call.env.DIRECTORY, principalId);
	if (!target) throw new OperationError("not_found", "No principal has that id.");
	if (target.org_role === "owner" && call.caller.principal.id !== target.id) {
		throw new OperationError("forbidden", "Only the owner can change the owner.");
	}
	return target;
}

/**
 * Nobody archives or deletes the owner or themselves, so the organization always keeps its owner and the
 * caller. Only a credential with every human scope can do it, so a narrow token cannot lock people out.
 * Nobody makes an invite link for the owner or themselves either: a link is a bearer credential, and the owner
 * from before migration 0004 can have no password.
 */
function assertNotOwnerOrSelf(
	call: CallContext,
	target: PrincipalRecord,
	action: "archive" | "delete" | "make an invite link for",
): void {
	if (target.org_role === "owner") throw new OperationError("forbidden", `Nobody can ${action} the owner.`);
	if (target.id === call.caller.principal.id) throw new OperationError("forbidden", `You cannot ${action} yourself.`);
	assertFullCredential(call.caller);
}

/**
 * A principal of the directory list, with the handle of a mention in Chat. Only an owner or an admin reads
 * `description` and `created_by` in the directory. Each other caller gets null for the two fields.
 *
 * `mail_approval` has the addresses that an agent mails with no approval, and its copy list. Only the agent
 * and the people who manage it read them. Each other caller gets null. `suggestion_accept` has the same rule.
 */
function toDirectoryEntry(caller: AuthContext, record: DirectoryRecord, agentsAccept: boolean): DirectoryEntry {
	const full = {
		...toPrincipalOutput(record, agentsAccept),
		handle: mentionHandle(record.address, record.sharedLocal),
	};
	const seesRule = record.kind === "agent" && (caller.principal.id === record.id || canManageAgent(caller, record));
	const entry = seesRule ? full : { ...full, mail_approval: null, suggestion_accept: null };
	return isAdmin(caller) ? entry : { ...entry, description: null, created_by: null };
}

/**
 * The team mailboxes as this caller reads them. `approved_recipients` of a member has the addresses that the
 * member mails with no approval. Only an owner, an admin, a person who is a member of that mailbox, and the
 * member of the row read them. Each other caller gets an empty list.
 */
function teamMailboxesFor(caller: AuthContext, mailboxes: readonly TeamMailboxRecord[]): TeamMailboxRecord[] {
	if (caller.kind === "human" && isAdmin(caller)) return [...mailboxes];
	const me = caller.principal.id;
	return mailboxes.map((mailbox) => {
		const inside = caller.kind === "human" && mailbox.members.some((member) => member.principal_id === me);
		if (inside) return mailbox;
		return {
			...mailbox,
			members: mailbox.members.map((member) =>
				member.principal_id === me ? member : { ...member, approved_recipients: [] },
			),
		};
	});
}

const DIRECTORY_CHANGED = "The directory changed during the request. Load it again and try again.";

/**
 * A sign-in gives a session with every human scope. So only a credential that holds every human scope
 * can change how a person signs in, and a narrow token cannot become a full session or lock a person out.
 */
export function assertFullCredential(caller: AuthContext): void {
	const missing = ALL_SCOPES.filter((scope) => !caller.scopes.has(scope));
	if (missing.length > 0) {
		throw new OperationError(
			"forbidden",
			`A sign-in gives every human scope. Your credential does not hold ${missing.join(", ")}.`,
		);
	}
}

/**
 * A browser session that changes its own two-step verification or adds a passkey proves the current password
 * again, so somebody with a stolen session cookie cannot make a sign-in of their own. A wrong password counts toward
 * the sign-in lock. An API token does not need it: a token with every human scope is the recovery credential
 * of the owner. A person without a password has nothing to prove.
 */
async function confirmCurrentPassword(
	call: CallContext,
	target: PrincipalRecord,
	currentPassword: string | undefined,
): Promise<void> {
	if (call.caller.credential !== "session" || target.id !== call.caller.principal.id || !target.password_set) return;
	if (currentPassword === undefined) {
		throw new OperationError("forbidden", "Enter your current password to change how you sign in.");
	}
	if (!(await confirmPassword(call.env.DIRECTORY, target.id, currentPassword))) {
		throw new OperationError(
			"forbidden",
			`The current password is not correct. After too many failed attempts, sign-in stops for ${SIGN_IN_LOCK_MINUTES} minutes.`,
		);
	}
}

/** The session that makes the call. A credential change from it commits only while it still exists. */
function liveSession(call: CallContext): string | null {
	return call.caller.credential === "session" ? call.caller.sessionHash : null;
}

const TOO_MANY_PASSKEYS = `You have ${PASSKEY_LIMITS.perPerson} passkeys and security keys, the most that a person can have. Remove one first.`;

/** A passkey without its credential id. */
function toPasskeyOutput({ id, name, kind, created_at, last_used_at }: Passkey): Passkey {
	return { id, name, kind, created_at, last_used_at };
}

const SESSION_ENDED = "This session ended during the request. Sign in again.";

/** The invite of the result: the link on the origin of the request, with the secret after the `#`. */
function inviteOutput(call: CallContext, invite: NewInvite) {
	return { url: inviteUrl(call.origin, invite), expires_at: invite.expiresAt };
}

/**
 * Opens a new mailbox, so it copies the AI defaults of Admin › AI now and not at its first use (see the
 * `ai` README). A failure does not fail the create: the mailbox then copies the defaults at its first use.
 */
async function startMailbox(env: Env, mailboxId: string): Promise<void> {
	try {
		const stub: DurableObjectStub<import("../mail/index.ts").MailboxDO> = env.MAILBOX.get(
			env.MAILBOX.idFromName(mailboxId),
		);
		await stub.start();
	} catch (error) {
		log("warn", "new mailbox did not start", { mailboxId, error: String(error) });
	}
}

export const identityHandlers: Pick<HandlerMap<CallContext>, IdentityOperation | keyof typeof oauthHandlers> = {
	...oauthHandlers,
	async "directory.get_session_settings"(call) {
		return readSessionSettings(call.env.DIRECTORY);
	},

	async "directory.update_session_settings"(call, input) {
		if (!isAdmin(call.caller)) {
			throw new OperationError(
				"forbidden",
				"Only owners and admins can change the session settings of the organization.",
			);
		}
		// A lower limit ends sessions of each person, so the change needs the credential of a sign-in.
		assertFullCredential(call.caller);
		const settings = await updateSessionSettings(call.env.DIRECTORY, input, Date.now());
		audit({
			op: "directory.update_session_settings",
			actor: call.caller.id,
			actorKind: call.caller.kind,
			credential: call.caller.credential,
			target: "max_days",
			code: settings.max_days === null ? "none" : String(settings.max_days),
			result: "ok",
			requestId: call.requestId,
		});
		return settings;
	},

	async "directory.get_offline_settings"(call) {
		return readOfflineSettings(call.env.DIRECTORY);
	},

	async "directory.update_offline_settings"(call, input) {
		if (!isAdmin(call.caller)) {
			throw new OperationError(
				"forbidden",
				"Only owners and admins can change the offline setting of the organization.",
			);
		}
		// The setting lets a device keep a copy of the data of each person, so the change needs the credential of
		// a sign-in, as the session settings do.
		assertFullCredential(call.caller);
		const settings = await updateOfflineSettings(call.env.DIRECTORY, input, Date.now());
		audit({
			op: "directory.update_offline_settings",
			actor: call.caller.id,
			actorKind: call.caller.kind,
			credential: call.caller.credential,
			target: "offline",
			code: settings.offline,
			result: "ok",
			requestId: call.requestId,
		});
		return settings;
	},

	async "directory.get_service_settings"(call) {
		return readServiceSettings(call.env.DIRECTORY);
	},

	async "directory.update_service_settings"(call, input) {
		if (!isAdmin(call.caller)) {
			throw new OperationError("forbidden", "Only owners and admins can change the services of the organization.");
		}
		// The change applies to each person and to inbound mail, so it needs the credential of a sign-in, as the
		// session settings do.
		assertFullCredential(call.caller);
		const settings = await updateServiceSettings(call.env.DIRECTORY, input, Date.now());
		audit({
			op: "directory.update_service_settings",
			actor: call.caller.id,
			actorKind: call.caller.kind,
			credential: call.caller.credential,
			target: "services",
			// The change only: a second admin can change a different service at the same time.
			code: SERVICES.filter((service) => input[service] !== undefined)
				.map((service) => `${service}=${input[service] ? "on" : "off"}`)
				.join(","),
			result: "ok",
			requestId: call.requestId,
		});
		return settings;
	},

	async "directory.get_sign_in_settings"(call) {
		if (!isAdmin(call.caller)) {
			throw new OperationError("forbidden", "Only owners and admins can read the sign-in settings.");
		}
		return readSignInSettings(call.env.DIRECTORY);
	},

	async "directory.update_sign_in_settings"(call, input) {
		if (!isAdmin(call.caller)) {
			throw new OperationError("forbidden", "Only owners and admins can change the sign-in settings.");
		}
		// The limit protects the sign-in of each person, so the change needs the credential of a sign-in, as the
		// session settings do.
		assertFullCredential(call.caller);
		const settings = await updateSignInSettings(call.env.DIRECTORY, input, Date.now());
		audit({
			op: "directory.update_sign_in_settings",
			actor: call.caller.id,
			actorKind: call.caller.kind,
			credential: call.caller.credential,
			target: "passkey_starts_per_minute",
			code: String(settings.passkey_starts_per_minute),
			result: "ok",
			requestId: call.requestId,
		});
		return settings;
	},

	async "directory.list_mail_domains"(call) {
		if (!isAdmin(call.caller))
			throw new OperationError("forbidden", "Only owners and admins can read mail domain settings.");
		return { mail_domains: [...(await mailDomains(call.env.DIRECTORY))] };
	},

	async "directory.check_address"(call, input) {
		if (!isAdmin(call.caller)) throw new OperationError("forbidden", "Only owners and admins can check addresses.");
		const address = input.address.toLowerCase();
		// The checks of a create. The insert of the create does the unique check again.
		const unavailable = (reason: "plus_tag" | "domain_not_saved" | "taken", message: string) => ({
			address,
			available: false,
			reason,
			message,
		});
		if (address.slice(0, address.lastIndexOf("@")).includes("+")) {
			return unavailable("plus_tag", "An address cannot contain +. Mail to user+tag goes to user.");
		}
		if (!(await mailDomains(call.env.DIRECTORY)).has(domainOf(address))) {
			return unavailable(
				"domain_not_saved",
				"The domain is not a saved email domain. Add it in Admin › Email domains.",
			);
		}
		// Only owners and admins call the check, with directory.read, so the message names the holder.
		const holder = await addressHolderText(call.env.DIRECTORY, address);
		if (holder) return unavailable("taken", holder);
		return { address, available: true, reason: null, message: null };
	},

	async "directory.add_mail_domain"(call, input) {
		if (!isAdmin(call.caller)) throw new OperationError("forbidden", "Only owners and admins can add mail domains.");
		await addMailDomain(call.env.DIRECTORY, input.domain);
		auditOk(call, "directory.add_mail_domain", input.domain);
		return { mail_domains: [...(await mailDomains(call.env.DIRECTORY))] };
	},

	async "directory.remove_mail_domain"(call, input) {
		if (!isAdmin(call.caller)) throw new OperationError("forbidden", "Only owners and admins can remove mail domains.");
		await removeMailDomain(call.env.DIRECTORY, input.domain);
		auditOk(call, "directory.remove_mail_domain", input.domain);
		return { mail_domains: [...(await mailDomains(call.env.DIRECTORY))] };
	},

	async "account.whoami"(call) {
		return {
			principal: await principalOutput(call.env.DIRECTORY, call.caller.principal),
			scopes: [...call.caller.scopes],
			missing_scopes: missingScopes(call.caller),
			services: [...call.caller.services],
			credential: call.caller.credential,
			sign_in:
				call.caller.kind === "human"
					? { password_set: call.caller.principal.password_set, totp_enabled: call.caller.principal.totp_enabled }
					: null,
			session_ends_at: call.caller.sessionEndsAt === null ? null : new Date(call.caller.sessionEndsAt).toISOString(),
		};
	},

	async "directory.list_principals"(call, input) {
		const after =
			input.cursor === undefined ? null : decodeCursor<DirectoryPosition>(input.cursor, ["string", "string", "string"]);
		if (input.order === "match" && input.cursor !== undefined) {
			throw new OperationError("invalid", 'The order "match" has one page, so it takes no cursor.');
		}
		if (input.cursor !== undefined && after === null) {
			throw new OperationError(
				"invalid",
				"The cursor is not valid. Use next_cursor from the last page of the same list.",
			);
		}
		const page = await listPrincipalPage(call.env.DIRECTORY, {
			// The same fold as `lower` of SQLite: A to Z only. So an exact copy of "Élodie" finds Élodie.
			query: input.query?.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) ?? null,
			// A part of the name without accents: "garcia" finds "María García".
			folded: input.query === undefined ? null : searchFold(input.query),
			activeOnly: input.active_only === "true",
			sponsorId: input.sponsor_id ?? null,
			kind: input.kind ?? null,
			byMatch: input.order === "match" && input.query !== undefined,
			after,
			limit: input.limit ?? DIRECTORY_LIMITS.defaultPageSize,
		});
		const agentsAccept = await agentsAcceptFor(call.env.DIRECTORY, page.principals);
		return {
			principals: page.principals.map((record) => toDirectoryEntry(call.caller, record, agentsAccept)),
			next_cursor: page.next === null ? null : encodeCursor(page.next),
		};
	},

	async "directory.get_principals"(call, input) {
		const handles = [...new Set(commaListEntries(input.handles).map((handle) => handle.toLowerCase()))];
		// The principals that the handles can name, with the rules of a message of Chat (`mentionDirectory`).
		const named =
			handles.length === 0 ? null : mentionDirectory(await mentionCandidates(call.env.DIRECTORY, handles, []));
		const mentions = handles.flatMap((handle) => {
			const person = named?.byHandle.get(handle);
			return person ? [{ handle, principal_id: person.id }] : [];
		});
		const records = await getDirectoryRecords(call.env.DIRECTORY, [
			...commaListEntries(input.ids),
			...mentions.map((mention) => mention.principal_id),
		]);
		const agentsAccept = await agentsAcceptFor(call.env.DIRECTORY, records);
		return { principals: records.map((record) => toDirectoryEntry(call.caller, record, agentsAccept)), mentions };
	},

	async "directory.create_principal"(call, input) {
		if (!isAdmin(call.caller)) throw new OperationError("forbidden", "Only owners and admins can create principals.");
		const domains = await mailDomains(call.env.DIRECTORY);
		if (!domains.has(domainOf(input.address))) {
			throw new OperationError("invalid", "The address must use a saved mail domain. Check Admin settings.");
		}
		assertPrimaryAddress(input.address);
		let sponsorId: string | null = null;
		if (input.kind === "agent") {
			if (input.org_role) throw new OperationError("invalid", "An agent has no organization role.");
			if (input.password) throw new OperationError("invalid", "An agent has no password.");
			sponsorId = input.sponsor_id ?? call.caller.principal.id;
			await liveSponsor(call, sponsorId);
		} else {
			if (input.sponsor_id) throw new OperationError("invalid", "Only an agent has a sponsor.");
			// A first password and an invite link each give a sign-in with every human scope.
			assertFullCredential(call.caller);
		}
		// A person without a first password gets an invite link, in the transaction of the insert.
		const invite = input.kind === "human" && !input.password ? await newInvite() : null;
		// A new agent gets each agent scope for its own mailbox, its own drive and the actions that have no
		// mailbox, room or drive. Its memberships decide the rest. A narrow token cannot make an account that does
		// more than the token, so the credential of the call must hold each one, as for a new token.
		const agentScopes =
			input.kind === "agent" ? grantableScopes(call.caller, { kind: "agent", service: false }, AGENT_SCOPES) : [];
		await assertAddressFree(call.env.DIRECTORY, call.caller, input.address);
		// A new principal gets no API token. A person signs in with the password and creates tokens in Settings.
		// An app connects as an agent with OAuth, or a person who manages the agent creates a token.
		const created = await createPrincipal(
			call.env.DIRECTORY,
			{
				kind: input.kind,
				display_name: input.display_name,
				address: input.address,
				org_role: input.kind === "human" ? (input.org_role ?? "member") : null,
				sponsor_id: sponsorId,
				password_hash: input.kind === "human" && input.password ? await hashPassword(input.password) : null,
				created_by: call.caller.principal.id,
				agent_scopes: agentScopes,
			},
			{
				// A sponsor archived or deleted during the request must not get a new agent.
				...(sponsorId ? { liveSponsorId: sponsorId } : {}),
				...(invite
					? { afterCreate: (id: string) => [insertInvite(call.env.DIRECTORY, invite, id, call.caller.principal.id)] }
					: {}),
			},
		);
		if (!created) {
			throw new OperationError(
				"conflict",
				"A directory reset is in progress, or the sponsor changed during the request. Try again.",
			);
		}
		auditOk(call, "directory.create_principal", created.principal.id);
		// An agent starts with each AI feature off, so only the mailbox of a person needs the defaults now.
		if (input.kind === "human") await startMailbox(call.env, created.principal.id);
		return {
			principal: await principalOutput(call.env.DIRECTORY, created.principal),
			invite: invite ? inviteOutput(call, invite) : null,
		};
	},

	async "directory.create_invite"(call, input) {
		if (!isAdmin(call.caller)) throw new OperationError("forbidden", "Only owners and admins can make an invite link.");
		// An admin manages the sign-in of others, except the owner's.
		const target = await credentialOwner(call, input.principal_id);
		assertNotOwnerOrSelf(call, target, "make an invite link for");
		if (target.kind !== "human") throw new OperationError("invalid", "Only a person signs in with a password.");
		if (target.archived_at !== null) {
			throw new OperationError("conflict", "This person is archived. Restore the person first.");
		}
		if (target.password_set) {
			throw new OperationError(
				"conflict",
				"This person has a password. To help them sign in, set a new password with account.set_password.",
			);
		}
		if (target.totp_enabled) {
			throw new OperationError(
				"conflict",
				"Two-step verification is on for this person. Turn it off with account.disable_totp first.",
			);
		}
		const invite = await newInvite();
		if (!(await replaceInvite(call.env.DIRECTORY, invite, target.id, call.caller.principal.id))) {
			throw new OperationError("conflict", DIRECTORY_CHANGED);
		}
		auditOk(call, "directory.create_invite", target.id);
		return { invite: inviteOutput(call, invite) };
	},

	async "directory.create_service_account"(call, input) {
		if (!isAdmin(call.caller)) {
			throw new OperationError("forbidden", "Only owners and admins can create service accounts.");
		}
		// A new service account gets each service account scope for its own mailbox, its own drive and the
		// actions that have no mailbox, room or drive. Its memberships decide the rest. A narrow token cannot make an
		// account that does more than the token, so the credential of the call must hold each one.
		const scopes = grantableScopes(call.caller, { kind: "agent", service: true }, SERVICE_SCOPES);
		const domains = await mailDomains(call.env.DIRECTORY);
		if (!domains.has(domainOf(input.address))) {
			throw new OperationError("invalid", "The address must use a saved mail domain. Check Admin settings.");
		}
		assertPrimaryAddress(input.address);
		const sponsorId = input.sponsor_id ?? call.caller.principal.id;
		await liveSponsor(call, sponsorId);
		await assertAddressFree(call.env.DIRECTORY, call.caller, input.address);
		const created = await createPrincipal(
			call.env.DIRECTORY,
			{
				kind: "agent",
				service: true,
				display_name: input.display_name,
				address: input.address,
				org_role: null,
				sponsor_id: sponsorId,
				password_hash: null,
				description: input.description ?? null,
				created_by: call.caller.principal.id,
				agent_scopes: scopes,
			},
			// A sponsor archived or deleted during the request must not get a new service account.
			{ liveSponsorId: sponsorId },
		);
		if (!created) {
			throw new OperationError(
				"conflict",
				"A directory reset is in progress, or the sponsor changed during the request. Try again.",
			);
		}
		auditOk(call, "directory.create_service_account", created.principal.id);
		recordServiceChange(call, created.principal, "directory.create_service_account");
		return { principal: await principalOutput(call.env.DIRECTORY, created.principal) };
	},

	async "directory.list_service_account_activity"(call, input) {
		const target = await serviceAccountToRead(call, input.principal_id);
		const before = input.cursor === undefined ? null : decodeCursor<[number]>(input.cursor, ["number"]);
		if (input.cursor !== undefined && before === null) {
			throw new OperationError("invalid", "The cursor is not valid. Use next_cursor from the last page.");
		}
		const page = await call.env.PRINCIPAL.get(call.env.PRINCIPAL.idFromName(target.id)).listServiceActivity({
			before: before?.[0] ?? null,
			keyId: input.key_id ?? null,
			limit: input.limit ?? SERVICE_ACTIVITY_LIMITS.defaultPageSize,
		});
		return { entries: page.entries, next_cursor: page.next === null ? null : encodeCursor([page.next]) };
	},

	// The composition root adds the shared drives, the rooms and the items shared directly (`src/handlers.ts`).
	async "directory.get_member_access"(call, input) {
		return accessOf(call, await memberToRead(call, input.principal_id));
	},

	async "directory.get_agent_access"(call, input) {
		return accessOf(call, await agentToManage(call, input.principal_id, "read the access"));
	},

	async "directory.update_agent_policy"(call, input) {
		const target = await getPrincipal(call.env.DIRECTORY, input.principal_id);
		if (target?.kind !== "agent") throw new OperationError("not_found", "No agent has that id.");
		if (!canManageAgent(call.caller, target)) {
			throw new OperationError(
				"forbidden",
				target.service
					? "Only an owner or an admin can change the policy of a service account."
					: "Only the sponsor of the agent, an owner or an admin can change its policy.",
			);
		}
		const previousMode = await updateOutboundPolicy(call.env.DIRECTORY, target.id, input.mode, input.allowlist);
		if (!previousMode) throw new Error(`agent ${target.id} missing after update`);
		audit({
			op: "directory.update_agent_policy",
			actor: call.caller.principal.id,
			actorKind: call.caller.kind,
			credential: call.caller.credential,
			target: target.id,
			result: "ok",
			requestId: call.requestId,
			outboundMode: input.mode,
			previousOutboundMode: previousMode,
			allowlistSize: input.mode === "allowlist" ? input.allowlist.length : 0,
		});
		recordServiceChange(call, target, "directory.update_agent_policy");
		const updated = await getPrincipal(call.env.DIRECTORY, target.id);
		if (!updated) throw new Error(`agent ${target.id} missing after update`);
		return { principal: await principalOutput(call.env.DIRECTORY, updated) };
	},

	async "directory.update_agent_mail_approval"(call, input) {
		// The rule is a policy of the agent, so the same people change it as its outbound policy. Never the agent.
		const target = await agentToManage(call, input.principal_id, "change the approval rule");
		const changed = await updateAgentMailApproval(call.env.DIRECTORY, target.id, input);
		if (changed === "invalid") {
			throw new OperationError(
				"invalid",
				"Each id in auto_cc must be a person of this organization who is not archived.",
			);
		}
		if (!changed) throw new OperationError("not_found", "No agent or service account has that id.");
		// The line has the rule and the sizes of the two lists. It never holds an address.
		audit({
			op: "directory.update_agent_mail_approval",
			actor: call.caller.principal.id,
			actorKind: call.caller.kind,
			credential: call.caller.credential,
			target: target.id,
			result: "ok",
			requestId: call.requestId,
			code: [
				input.requires_approval === undefined ? null : `approval_${input.requires_approval ? "on" : "off"}`,
				input.approved_recipients === undefined ? null : `approved_${input.approved_recipients.length}`,
				input.auto_cc === undefined ? null : `auto_cc_${input.auto_cc.length}`,
			]
				.filter((part) => part !== null)
				.join(","),
		});
		recordServiceChange(call, target, "directory.update_agent_mail_approval");
		const updated = await getPrincipal(call.env.DIRECTORY, target.id);
		if (!updated) throw new Error(`agent ${target.id} missing after update`);
		return { principal: await principalOutput(call.env.DIRECTORY, updated) };
	},

	async "directory.update_agent_suggestions"(call, input) {
		// It is a policy of the agent, so the same people change it as its outbound policy. Never the agent.
		const target = await agentToManage(call, input.principal_id, "change the setting of suggestions");
		if (!(await updateAgentSuggestions(call.env.DIRECTORY, target.id, input.accept))) {
			throw new OperationError("not_found", "No agent or service account has that id.");
		}
		audit({
			op: "directory.update_agent_suggestions",
			actor: call.caller.principal.id,
			actorKind: call.caller.kind,
			credential: call.caller.credential,
			target: target.id,
			code: input.accept,
			result: "ok",
			requestId: call.requestId,
		});
		recordServiceChange(call, target, "directory.update_agent_suggestions");
		const updated = await getPrincipal(call.env.DIRECTORY, target.id);
		if (!updated) throw new Error(`agent ${target.id} missing after update`);
		return { principal: await principalOutput(call.env.DIRECTORY, updated) };
	},

	async "directory.update_principal"(call, input) {
		const target = await principalToManage(call, input.principal_id, "change");
		if (input.org_role !== undefined) {
			if (target.kind !== "human") throw new OperationError("invalid", "An agent has no organization role.");
			if (target.org_role === "owner") throw new OperationError("invalid", "The role of the owner cannot change.");
			if (target.id === call.caller.principal.id) {
				throw new OperationError("forbidden", "You cannot change your own role.");
			}
			assertFullCredential(call.caller);
		}
		if (input.sponsor_id !== undefined) {
			if (target.kind !== "agent") {
				throw new OperationError("invalid", "Only an agent or a service account has a sponsor.");
			}
			await liveSponsor(call, input.sponsor_id);
		}
		if (input.description !== undefined && !target.service) {
			throw new OperationError("invalid", "Only a service account has a description.");
		}
		const changes = {
			display_name: input.display_name,
			org_role: input.org_role,
			sponsor_id: input.sponsor_id,
			description: input.description,
		};
		if (!(await updatePrincipal(call.env.DIRECTORY, target.id, changes))) {
			throw new OperationError("conflict", DIRECTORY_CHANGED);
		}
		auditOk(call, "directory.update_principal", target.id);
		recordServiceChange(call, target, "directory.update_principal");
		return { principal: await principalOutput(call.env.DIRECTORY, await principalAfterChange(call, target.id)) };
	},

	async "directory.archive_principal"(call, input) {
		const target = await principalToManage(call, input.principal_id, "archive");
		assertNotOwnerOrSelf(call, target, "archive");
		// An archived person could still act through the tokens of an agent that they sponsor.
		const agents = await countSponsoredAgents(call.env.DIRECTORY, target.id, { activeOnly: true });
		if (agents > 0) throw new OperationError("conflict", sponsoredText(target.display_name, agents, "archive"));
		await archivePrincipal(call.env.DIRECTORY, target.id);
		const archived = await principalAfterChange(call, target.id);
		if (archived.archived_at === null) throw new OperationError("conflict", DIRECTORY_CHANGED);
		auditOk(call, "directory.archive_principal", target.id);
		recordServiceChange(call, target, "directory.archive_principal");
		return { principal: await principalOutput(call.env.DIRECTORY, archived) };
	},

	async "directory.restore_principal"(call, input) {
		const target = await principalToManage(call, input.principal_id, "restore");
		assertFullCredential(call.caller);
		if (target.kind === "agent" && target.archived_at !== null) {
			const sponsor = target.sponsor_id ? await getPrincipal(call.env.DIRECTORY, target.sponsor_id) : null;
			if (!sponsor || sponsor.archived_at !== null) {
				throw new OperationError(
					"invalid",
					`The sponsor of this ${target.service ? "service account" : "agent"} is archived. Give it a different sponsor first.`,
				);
			}
		}
		await restorePrincipal(call.env.DIRECTORY, target.id);
		const restored = await principalAfterChange(call, target.id);
		if (restored.archived_at !== null) throw new OperationError("conflict", DIRECTORY_CHANGED);
		auditOk(call, "directory.restore_principal", target.id);
		recordServiceChange(call, target, "directory.restore_principal");
		return { principal: await principalOutput(call.env.DIRECTORY, restored) };
	},

	async "directory.delete_principal"(call, input) {
		const target = await principalToManage(call, input.principal_id, "delete");
		assertNotOwnerOrSelf(call, target, "delete");
		const agents = await countSponsoredAgents(call.env.DIRECTORY, target.id);
		if (agents > 0) throw new OperationError("conflict", sponsoredText(target.display_name, agents, "delete"));
		if (!(await deletePrincipal(call.env.DIRECTORY, target.id)))
			throw new OperationError("conflict", DIRECTORY_CHANGED);
		auditOk(call, "directory.delete_principal", target.id);
		recordServiceChange(call, target, "directory.delete_principal");
		return { principal_id: target.id };
	},

	async "directory.list_team_mailboxes"(call) {
		return { team_mailboxes: teamMailboxesFor(call.caller, await listTeamMailboxes(call.env.DIRECTORY)) };
	},

	async "directory.create_team_mailbox"(call, input) {
		if (!isAdmin(call.caller)) {
			throw new OperationError("forbidden", "Only owners and admins can create team mailboxes.");
		}
		const domains = await mailDomains(call.env.DIRECTORY);
		if (!domains.has(domainOf(input.address))) {
			throw new OperationError("invalid", "The address must use a saved mail domain. Check Admin settings.");
		}
		assertPrimaryAddress(input.address);
		const unknown = await unknownPrincipalIds(call.env.DIRECTORY, input.member_ids);
		if (unknown.length > 0) throw new OperationError("not_found", `No principal has the id ${unknown.join(", ")}.`);
		// Each first member gets each scope in the mailbox. The membership alone decides what an agent can do in
		// it: nothing changes on the agent.
		const { DIRECTORY } = call.env;
		const firstMembers = await getPrincipals(DIRECTORY, input.member_ids);
		await assertAddressFree(DIRECTORY, call.caller, input.address);
		const mailbox = await createTeamMailbox(DIRECTORY, {
			display_name: input.display_name,
			address: input.address,
			member_ids: input.member_ids,
			created_by: call.caller.principal.id,
		});
		if (!mailbox) {
			throw new OperationError("conflict", "A directory reset is in progress. Try again after it completes.");
		}
		auditOk(call, "directory.create_team_mailbox", mailbox.id);
		for (const member of mailbox.members) {
			auditOk(
				call,
				"directory.add_team_mailbox_member",
				`${mailbox.id}:${member.principal_id}:${member.scopes.join(",")}`,
			);
		}
		for (const member of firstMembers) {
			if (mailbox.member_ids.includes(member.id))
				recordServiceChange(call, member, "directory.add_team_mailbox_member");
		}
		await startMailbox(call.env, mailbox.id);
		return { team_mailbox: mailbox };
	},

	async "directory.update_team_mailbox"(call, input) {
		const mailbox = await teamMailboxToManage(call, input.mailbox_id, "rename");
		if (!(await renameTeamMailbox(call.env.DIRECTORY, mailbox.id, input.display_name))) {
			throw new OperationError("conflict", DIRECTORY_CHANGED);
		}
		auditOk(call, "directory.update_team_mailbox", mailbox.id);
		return { team_mailbox: await teamMailboxAfterChange(call, mailbox.id) };
	},

	async "directory.set_team_mailbox_access"(call, input) {
		const mailbox = await teamMailboxToManage(call, input.mailbox_id, "change the access of");
		const access = {
			everyone_scopes: input.everyone_scopes,
			open_to_agents: input.open_to_agents,
			open_to_service_accounts: input.open_to_service_accounts,
		};
		if (!(await setTeamMailboxAccess(call.env.DIRECTORY, mailbox.id, access))) {
			throw new OperationError("conflict", DIRECTORY_CHANGED);
		}
		const after = await teamMailboxAfterChange(call, mailbox.id);
		// A call that changes nothing writes no line, as for a member.
		if (
			!sameIds(mailbox.everyone_scopes, after.everyone_scopes) ||
			mailbox.open_to_agents !== after.open_to_agents ||
			mailbox.open_to_service_accounts !== after.open_to_service_accounts
		) {
			const kinds = `agents_${after.open_to_agents ? "on" : "off"}:services_${after.open_to_service_accounts ? "on" : "off"}`;
			auditOk(
				call,
				"directory.set_team_mailbox_access",
				`${mailbox.id}:everyone:${after.everyone_scopes.join(",")}:${kinds}`,
			);
		}
		return { team_mailbox: after };
	},

	async "directory.add_team_mailbox_member"(call, input) {
		const mailbox = await teamMailboxToManage(call, input.mailbox_id, "change the members of");
		const { DIRECTORY } = call.env;
		const current = mailbox.members.find((entry) => entry.principal_id === input.principal_id);
		// The membership alone decides what the member can do in the mailbox. An agent uses it at once with each
		// of its tokens: nothing changes on the agent.
		const target = await getPrincipal(DIRECTORY, input.principal_id);
		if (!target) throw new OperationError("not_found", "No principal has that id.");
		const changes = {
			scopes: input.scopes,
			requires_approval: input.requires_approval,
			approved_recipients: input.approved_recipients,
		};
		if (!(await addTeamMailboxMember(DIRECTORY, mailbox.id, target.id, call.caller.principal.id, changes))) {
			// A member always has a row, so only a new member can find the mailbox full, or be deleted during the call.
			if (!(await getPrincipal(DIRECTORY, target.id)))
				throw new OperationError("not_found", "No principal has that id.");
			throw new OperationError("invalid", `A team mailbox can have at most ${TEAM_MAILBOX_LIMITS.members} members.`);
		}
		const after = await teamMailboxAfterChange(call, mailbox.id);
		const now = after.members.find((entry) => entry.principal_id === input.principal_id);
		const stored = now?.scopes ?? [];
		const member = await principalAfterChange(call, input.principal_id);
		// A call that changes nothing writes no line, so a script can send the wanted members again.
		if (!current || !sameIds(current.scopes, stored)) {
			auditOk(call, "directory.add_team_mailbox_member", `${mailbox.id}:${member.id}:${stored.join(",")}`);
			recordServiceChange(call, member, "directory.add_team_mailbox_member");
		}
		// A change of the approval rule gets its own line. The line never holds an address.
		if (
			now &&
			(now.requires_approval !== (current?.requires_approval ?? false) ||
				!sameIds(now.approved_recipients, current?.approved_recipients ?? []))
		) {
			auditOk(
				call,
				"directory.add_team_mailbox_member",
				`${mailbox.id}:${member.id}:approval_${now.requires_approval ? "on" : "off"}:approved_${now.approved_recipients.length}`,
			);
		}
		return { team_mailbox: after };
	},

	async "directory.remove_team_mailbox_member"(call, input) {
		await teamMailboxToManage(call, input.mailbox_id, "change the members of");
		await removeTeamMailboxMember(call.env.DIRECTORY, input.mailbox_id, input.principal_id);
		auditOk(call, "directory.remove_team_mailbox_member", `${input.mailbox_id}:${input.principal_id}`);
		const member = await getPrincipal(call.env.DIRECTORY, input.principal_id);
		if (member) recordServiceChange(call, member, "directory.remove_team_mailbox_member");
		return { team_mailbox: await teamMailboxAfterChange(call, input.mailbox_id) };
	},

	async "directory.list_mailbox_aliases"(call, input) {
		const { DIRECTORY } = call.env;
		const own = call.caller.principal.id === input.mailbox_id;
		const member =
			!own &&
			isTeamMailboxId(input.mailbox_id) &&
			(await teamMailboxScopes(DIRECTORY, input.mailbox_id, call.caller.principal.id)) !== null;
		if (!own && !member && !isAdmin(call.caller)) {
			throw new OperationError(
				"forbidden",
				"Only an owner, an admin, the principal itself or a principal that can use the team mailbox can read its aliases.",
			);
		}
		const mailbox = await getMailbox(DIRECTORY, input.mailbox_id);
		if (!mailbox) throw new OperationError("not_found", "No mailbox has that id.");
		return await mailboxAliasesOutput(call, mailbox);
	},

	async "directory.add_mailbox_alias"(call, input) {
		const mailbox = await aliasMailboxToManage(call, input.mailbox_id, "add");
		const { DIRECTORY } = call.env;
		if (!(await mailDomains(DIRECTORY)).has(domainOf(input.address))) {
			throw new OperationError("invalid", "The address must use a saved mail domain. Check Admin settings.");
		}
		const result = await addMailboxAlias(DIRECTORY, mailbox.id, input.address, call.caller.principal.id);
		switch (result) {
			case "primary":
				throw new OperationError("conflict", "That address is the primary address of the mailbox.");
			case "taken":
				// Only owners and admins add aliases. With directory.read, they can read each mailbox and its aliases,
				// so the message names the holder.
				throw new OperationError(
					"conflict",
					(canNameAddressHolder(call.caller) ? await addressHolderText(DIRECTORY, input.address) : null) ??
						"That address belongs to another principal, team mailbox or alias.",
				);
			case "full":
				throw new OperationError("invalid", `A mailbox can have at most ${MAILBOX_ALIAS_LIMITS.aliases} aliases.`);
			case "gone":
				throw new OperationError("conflict", DIRECTORY_CHANGED);
			case "added":
				// A call that changes nothing writes no line, so a script can send the wanted aliases again.
				auditOk(call, "directory.add_mailbox_alias", `${mailbox.id}:${input.address}`);
				await recordAliasChange(call, mailbox, "directory.add_mailbox_alias");
				break;
			case "exists":
				break;
		}
		return await mailboxAliasesOutput(call, mailbox);
	},

	async "directory.remove_mailbox_alias"(call, input) {
		const mailbox = await aliasMailboxToManage(call, input.mailbox_id, "remove");
		if (mailbox.address === input.address) {
			throw new OperationError("invalid", "The primary address of a mailbox cannot be removed.");
		}
		if (await removeMailboxAlias(call.env.DIRECTORY, mailbox.id, input.address)) {
			auditOk(call, "directory.remove_mailbox_alias", `${mailbox.id}:${input.address}`);
			await recordAliasChange(call, mailbox, "directory.remove_mailbox_alias");
		}
		return await mailboxAliasesOutput(call, mailbox);
	},

	async "account.list_api_keys"(call, input) {
		const target = await credentialOwner(call, input.principal_id);
		return {
			api_keys: (await listApiKeys(call.env.DIRECTORY, target.id)).map((key) => toApiKeyOutput(key, target)),
		};
	},

	async "account.create_api_key"(call, input) {
		const target = await credentialOwner(call, input.principal_id);
		let scopes: Scope[];
		if (target.kind === "agent") {
			// A token of an agent or a service account only proves the identity of the agent. It has no scopes of its own.
			if (input.scopes !== undefined) {
				throw new OperationError(
					"invalid",
					"Do not send scopes for a token of an agent or a service account: the token only proves the identity. The memberships of the agent and its account scopes decide what it can do.",
				);
			}
			// The secret gives each scope of the agent. So the credential of the call must hold each one.
			grantableScopes(call.caller, target, target.agent_scopes);
			scopes = [];
		} else {
			if (input.scopes === undefined) throw new OperationError("invalid", "Send scopes: the scopes of the new token.");
			requireOwnShareKey(call.caller, target, input.scopes);
			scopes = grantableScopes(call.caller, target, input.scopes);
		}
		const created = await createApiKey(call.env.DIRECTORY, target.id, {
			label: input.label,
			scopes,
			created_by: call.caller.principal.id,
			description: input.description ?? null,
			expires_at: keyExpiry(input),
		});
		auditOk(call, "account.create_api_key", created.key.id);
		recordServiceChange(call, target, "account.create_api_key", created.key.id);
		return { api_key: { ...toApiKeyOutput(created.key, target), secret: created.secret } };
	},

	async "account.revoke_api_key"(call, input) {
		const key = await getApiKey(call.env.DIRECTORY, input.key_id);
		if (!key) throw new OperationError("not_found", "No API token has that id.");
		const owner = await credentialOwner(call, key.principal_id);
		const changed = await revokeApiKey(call.env.DIRECTORY, key.id, call.caller.principal.id);
		await endEventSockets(call.env, key.principal_id, { kind: "api_key", id: key.id });
		auditOk(call, "account.revoke_api_key", key.id);
		if (changed) recordServiceChange(call, owner, "account.revoke_api_key", key.id);
		return { revoked: true };
	},

	async "account.rotate_api_key"(call, input) {
		const key = await getApiKey(call.env.DIRECTORY, input.key_id);
		if (!key) throw new OperationError("not_found", "No API token has that id.");
		const owner = await credentialOwner(call, key.principal_id);
		// The new secret gives each scope of the token: for a token of an agent or a service account, each scope of
		// the agent. So the caller must hold each one, as for a new token.
		const given = owner.kind === "agent" ? owner.agent_scopes : key.scopes;
		// The new secret of a token of a person with mail.share goes to that person only.
		if (owner.kind !== "agent") requireOwnShareKey(call.caller, owner, given);
		const notHeld = given.filter((scope) => !call.caller.scopes.has(scope));
		if (notHeld.length > 0) {
			throw new OperationError(
				"forbidden",
				`Your credential does not hold ${notHeld.join(", ")}, so it cannot rotate this token.`,
			);
		}
		const overlapMinutes = input.overlap_minutes ?? API_KEY_LIMITS.rotationOverlapMinutes.default;
		const rotated = await rotateApiKey(call.env.DIRECTORY, key.id, call.caller.principal.id, overlapMinutes * 60_000);
		if (!rotated) {
			const now = await getApiKey(call.env.DIRECTORY, key.id);
			throw new OperationError(
				"conflict",
				!now || now.revoked_at !== null
					? "This token is revoked. Create a new token."
					: keyExpired(now)
						? "This token expired. Create a new token."
						: "The old secret of the last rotation still works. Wait for its end, or call account.end_api_key_rotation first.",
			);
		}
		auditOk(call, "account.rotate_api_key", key.id);
		recordServiceChange(call, owner, "account.rotate_api_key", key.id);
		return { api_key: { ...toApiKeyOutput(rotated.key, owner), secret: rotated.secret } };
	},

	async "account.end_api_key_rotation"(call, input) {
		const key = await getApiKey(call.env.DIRECTORY, input.key_id);
		if (!key) throw new OperationError("not_found", "No API token has that id.");
		const owner = await credentialOwner(call, key.principal_id);
		// Only a call that stops a live old secret is a change, as only a revoke of a live token is.
		const live = key.prev_expires_at !== null && Date.parse(key.prev_expires_at) > Date.now();
		const ended = await endApiKeyRotation(call.env.DIRECTORY, key.id);
		if (!ended) throw new OperationError("not_found", "No API token has that id.");
		if (live) {
			auditOk(call, "account.end_api_key_rotation", key.id);
			recordServiceChange(call, owner, "account.end_api_key_rotation", key.id);
		}
		return { api_key: toApiKeyOutput(ended, owner) };
	},

	async "account.set_password"(call, input) {
		const target = await credentialOwner(call, input.principal_id);
		if (target.kind !== "human") throw new OperationError("invalid", "Only a person has a password.");
		assertFullCredential(call.caller);
		// A browser session does not prove the current password first.
		// The change ends the other sessions of the person, so somebody who knew the old password loses
		// each session made with it. The session that makes its own change stays.
		const keep = target.id === call.caller.principal.id ? call.caller.sessionHash : null;
		const hash = await hashPassword(input.password);
		if (!(await setPassword(call.env.DIRECTORY, target.id, hash, keep, liveSession(call)))) {
			throw new OperationError("unauthenticated", SESSION_ENDED);
		}
		auditOk(call, "account.set_password", target.id);
		return { principal_id: target.id };
	},

	async "account.create_totp_secret"(call) {
		assertFullCredential(call.caller);
		const secret = newTotpSecret();
		await setPendingTotpSecret(call.env, call.caller.principal.id, secret);
		auditOk(call, "account.create_totp_secret", call.caller.principal.id);
		return { secret, otpauth_uri: otpauthUri(secret, call.caller.principal.address) };
	},

	async "account.enable_totp"(call, input) {
		assertFullCredential(call.caller);
		await confirmCurrentPassword(call, call.caller.principal, input.current_password);
		const id = call.caller.principal.id;
		const pending = await pendingTotpSecret(call.env, id);
		// A sealed secret that does not open is as no secret: the person starts again.
		if (!pending?.secret) {
			throw new OperationError("conflict", "Start with account.create_totp_secret, then send a code.");
		}
		const step = await matchTotp(pending.secret, input.code, null);
		if (step === null) {
			throw new OperationError(
				"invalid",
				"The code is not correct. Make sure that the clock of the device is correct, then try the newest code.",
			);
		}
		if (!(await enableTotp(call.env.DIRECTORY, id, pending.stored, step, call.caller.sessionHash, liveSession(call)))) {
			throw new OperationError("conflict", "A newer setup replaced this secret, or this session ended. Start again.");
		}
		auditOk(call, "account.enable_totp", id);
		return { totp_enabled: true };
	},

	async "account.disable_totp"(call, input) {
		const target = await credentialOwner(call, input.principal_id);
		if (target.kind !== "human") throw new OperationError("invalid", "Only a person has two-step verification.");
		assertFullCredential(call.caller);
		await confirmCurrentPassword(call, target, input.current_password);
		if (!(await disableTotp(call.env.DIRECTORY, target.id, liveSession(call)))) {
			throw new OperationError("unauthenticated", SESSION_ENDED);
		}
		auditOk(call, "account.disable_totp", target.id);
		return { principal_id: target.id, totp_enabled: false };
	},

	async "account.list_passkeys"(call, input) {
		const target = await credentialOwner(call, input.principal_id);
		return { passkeys: (await listPasskeys(call.env.DIRECTORY, target.id)).map(toPasskeyOutput) };
	},

	async "account.create_passkey_options"(call, input) {
		assertFullCredential(call.caller);
		const { principal } = call.caller;
		// The password comes first: the authenticator makes its passkey before account.add_passkey.
		await confirmCurrentPassword(call, principal, input.current_password);
		const passkeys = await listPasskeys(call.env.DIRECTORY, principal.id);
		if (passkeys.length >= PASSKEY_LIMITS.perPerson) throw new OperationError("conflict", TOO_MANY_PASSKEYS);
		return {
			challenge: await newChallenge(call.env.DIRECTORY, {
				principalId: principal.id,
				sessionHash: call.caller.sessionHash,
			}),
			rp_id: passkeyHost(call.origin),
			user: { id: principal.id, name: principal.address, display_name: principal.display_name },
			algorithms: [...PASSKEY_ALGORITHMS],
			exclude_credential_ids: passkeys.map((passkey) => passkey.credential_id),
			timeout_ms: PASSKEY_LIMITS.answerSeconds * 1000,
		};
	},

	async "account.add_passkey"(call, input) {
		assertFullCredential(call.caller);
		const { principal, sessionHash } = call.caller;
		const db = call.env.DIRECTORY;
		let signCount: number;
		try {
			const challenge = readClientData(input.client_data_json, "webauthn.create", call.origin);
			if (!(await useChallenge(db, challenge, { principalId: principal.id, sessionHash }))) {
				throw new PasskeyRefused("the challenge expired, or it is not for you");
			}
			({ signCount } = await verifyNewPasskey(input, passkeyHost(call.origin)));
		} catch (error) {
			if (!(error instanceof PasskeyRefused)) throw error;
			throw new OperationError("invalid", `Asterra cannot save this passkey: ${error.message}. Start again.`);
		}
		const passkey = await insertPasskey(
			db,
			principal.id,
			{ ...input, signCount, kind: passkeyKind(input.transports) },
			liveSession(call),
		);
		if (!passkey) {
			const full = (await listPasskeys(db, principal.id)).length >= PASSKEY_LIMITS.perPerson;
			throw new OperationError(
				"conflict",
				full ? TOO_MANY_PASSKEYS : "An account already has this passkey, or this session ended. Start again.",
			);
		}
		auditOk(call, "account.add_passkey", passkey.id);
		return { passkey };
	},

	async "account.rename_passkey"(call, input) {
		// The name tells the person which device to remove. So it needs the credential that can add and remove a passkey.
		assertFullCredential(call.caller);
		const passkey = await renamePasskey(call.env.DIRECTORY, input.passkey_id, call.caller.principal.id, input.name);
		if (!passkey) throw new OperationError("not_found", "You have no passkey with that id.");
		auditOk(call, "account.rename_passkey", passkey.id);
		return { passkey };
	},

	async "account.remove_passkey"(call, input) {
		const ownerId = await passkeyOwner(call.env.DIRECTORY, input.passkey_id);
		if (!ownerId) throw new OperationError("not_found", "No passkey has that id.");
		const target = await credentialOwner(call, ownerId);
		assertFullCredential(call.caller);
		// The session that removes a passkey of its own person stays.
		const keep = target.id === call.caller.principal.id ? call.caller.sessionHash : null;
		if (!(await deletePasskey(call.env.DIRECTORY, input.passkey_id, target.id, keep, liveSession(call)))) {
			throw new OperationError(
				"conflict",
				"Somebody removed this passkey, or this session ended. Load the page again.",
			);
		}
		auditOk(call, "account.remove_passkey", input.passkey_id);
		return { removed: true };
	},
};

/**
 * The team mailbox that the call changes: its name, its members or its access. Only owners and admins
 * change them. A member, also an agent, can never add itself or others: an agent holds no
 * `directory.write` scope, and these operations accept humans only.
 */
async function teamMailboxToManage(
	call: CallContext,
	mailboxId: string,
	action: "rename" | "change the members of" | "change the access of",
): Promise<TeamMailboxRecord> {
	if (!isAdmin(call.caller)) {
		throw new OperationError("forbidden", `Only owners and admins can ${action} a team mailbox.`);
	}
	const mailbox = await getTeamMailbox(call.env.DIRECTORY, mailboxId);
	if (!mailbox) throw new OperationError("not_found", "No team mailbox has that id.");
	return mailbox;
}

/**
 * The mailbox whose aliases the caller changes: owners and admins only. An address belongs to the
 * organization, so a member or an agent cannot take an address such as ceo@ for its own mailbox. Only the
 * owner changes the aliases of the own mailbox of the owner. Throws `not_found` for a mailbox that does not
 * exist, and for a deleted principal.
 */
async function aliasMailboxToManage(
	call: CallContext,
	mailboxId: string,
	action: "add" | "remove",
): Promise<MailboxRecord> {
	if (!isAdmin(call.caller)) {
		throw new OperationError("forbidden", `Only owners and admins can ${action} the aliases of a mailbox.`);
	}
	const mailbox = await getMailbox(call.env.DIRECTORY, mailboxId);
	if (!mailbox) throw new OperationError("not_found", "No mailbox has that id.");
	if (mailbox.kind === "personal" && mailbox.id !== call.caller.principal.id) {
		const target = await getPrincipal(call.env.DIRECTORY, mailbox.id);
		if (target?.org_role === "owner") {
			throw new OperationError("forbidden", `Only the owner can ${action} the aliases of the mailbox of the owner.`);
		}
	}
	return mailbox;
}

async function mailboxAliasesOutput(call: CallContext, mailbox: MailboxRecord) {
	const aliases = await listMailboxAliases(call.env.DIRECTORY, mailbox.id);
	return { mailbox_id: mailbox.id, address: mailbox.address, aliases };
}

/** Records a change of the aliases of a service account in its activity log. */
async function recordAliasChange(call: CallContext, mailbox: MailboxRecord, op: string): Promise<void> {
	if (isTeamMailboxId(mailbox.id)) return;
	const principal = await getPrincipal(call.env.DIRECTORY, mailbox.id);
	if (principal) recordServiceChange(call, principal, op);
}

async function principalAfterChange(call: CallContext, principalId: string): Promise<PrincipalRecord> {
	const principal = await getPrincipal(call.env.DIRECTORY, principalId);
	if (!principal) throw new OperationError("conflict", DIRECTORY_CHANGED);
	return principal;
}

async function teamMailboxAfterChange(call: CallContext, mailboxId: string): Promise<TeamMailboxRecord> {
	const mailbox = await getTeamMailbox(call.env.DIRECTORY, mailboxId);
	if (!mailbox) throw new Error(`team mailbox ${mailboxId} missing after a change`);
	return mailbox;
}

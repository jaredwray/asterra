import {
	MAIL_LIMITS,
	MAILBOX_DELEGATE_LIMITS,
	MAILBOX_MEMBER_SCOPES,
	type MailboxMemberScope,
	type Message,
	mailboxMemberScopes,
	operations,
} from "@asterra/contracts";
import { autoLabelUnavailableReason, signinCodeUnavailableReason } from "../ai/index.ts";
import {
	agentMailboxes,
	agentMailboxFor,
	aliasesOfMailboxes,
	autoCcPeople,
	type CallContext,
	canReadAgentMailboxes,
	delegatedMailboxesOf,
	delegatedMailboxFor,
	fromAddressOf,
	getPrincipal,
	holdsForResource,
	isAdmin,
	isTeamMailboxId,
	listMailboxDelegates,
	type MailboxRecord,
	type MemberMailboxRecord,
	mailDomains,
	NO_APPROVAL,
	recordServiceMemberships,
	removeMailboxDelegate,
	type SenderApprovalRecord,
	setMailboxDelegate,
	teamMailboxesOf,
	teamMailboxFor,
} from "../identity/index.ts";
import { audit, bytesToBase64, type HandlerMap, log, OperationError, sha256Hex } from "../platform/index.ts";
import { autoDeleteDays, canOverrideAutoDelete } from "./autodelete.ts";
import { mailboxStub } from "./delivery.ts";
import {
	approvalRuleDenial,
	type DraftOperation,
	draftHandlers,
	holdForApproval,
	pendingApproval,
} from "./drafts/handlers.ts";
import type { Refusal, SendInput, SettingsPatch, StoredMailboxSettings, StoredMessage } from "./mailbox.ts";
import { readAttachment, senderVerification } from "./mime/parse.ts";
import { readOrgSettings, updateOrgSettings } from "./org-settings.ts";
import { deniedOutboundAddresses, outboundMode, outboundPolicyDenial } from "./outbound.ts";
import {
	composeOutgoing,
	normalizeCase,
	type Recipient,
	resolveRecipients,
	storeOutgoing,
	subjectOf,
} from "./outgoing.ts";
import { sanitizeHtml } from "./sanitize.ts";
import type { ScreenerContext, ScreenerSenderRecord } from "./screener/store.ts";
import { screenerEnabled } from "./screener/store.ts";
import { compileQuery, parseQuery, QueryError } from "./search.ts";
import { htmlToText } from "./threading.ts";
import { webhookHandlers } from "./webhooks.ts";

type MailOperation =
	| "mail.list_mailboxes"
	| "mail.list_delegates"
	| "mail.set_delegate"
	| "mail.remove_delegate"
	| "mail.get_settings"
	| "mail.update_settings"
	| "mail.get_mailbox_settings"
	| "mail.update_mailbox_settings"
	| "mail.get_org_settings"
	| "mail.update_org_settings"
	| "mail.list_screener"
	| "mail.screen_sender"
	| "mail.get_auto_labels"
	| "mail.update_auto_labels"
	| "mail.create_auto_label"
	| "mail.delete_auto_label"
	| "mail.run_auto_labels"
	| "mail.get_signin_codes"
	| "mail.update_signin_codes"
	| "mail.get_profile"
	| "mail.list_labels"
	| "mail.get_inbox_splits"
	| "mail.update_inbox_splits"
	| "mail.create_label"
	| "mail.delete_label"
	| "mail.list_threads"
	| "mail.get_thread"
	| "mail.get_message"
	| "mail.modify_threads"
	| "mail.snooze_threads"
	| "mail.send"
	| "mail.suggest_recipients"
	| "mail.get_attachment"
	| "mail.create_webhook_subscription"
	| "mail.list_webhook_subscriptions"
	| "mail.delete_webhook_subscription";

const DEFAULT_QUERY = "in:inbox";
const DEFAULT_PAGE = 25;
const DEFAULT_SUGGESTIONS = 10;

/** The own mailbox of the caller. Its id is the id of the principal. */
function ownMailbox(call: CallContext): MailboxRecord {
	const { principal } = call.caller;
	return { id: principal.id, kind: "personal", address: principal.address, display_name: principal.display_name };
}

/**
 * The mailbox of a person, for a delegate of that person. Null when the owner gave the caller no grant.
 * Throws `forbidden` for a delegate without one of the scopes in `needed`.
 */
async function delegatedMailbox(
	call: CallContext,
	mailboxId: string,
	needed: readonly MailboxMemberScope[],
): Promise<MemberMailboxRecord | null> {
	const record = await delegatedMailboxFor(call.env.DIRECTORY, mailboxId, call.caller.id);
	if (!record) return null;
	const missing = needed.filter((scope) => !record.scopes.includes(scope));
	if (missing.length > 0) {
		throw new OperationError(
			"forbidden",
			`Your access to this mailbox does not have ${missing.join(", ")}. The owner of the mailbox can add it.`,
		);
	}
	return record;
}

/**
 * A mailbox that is not the own mailbox of the caller, where a membership or a grant decides: a team mailbox
 * that the caller can use, or the mailbox of a person who lets the caller use it. Null for the id of a
 * principal who gave the caller no grant. Throws as `teamMailboxFor` and `delegatedMailbox` do.
 */
async function sharedMailbox(
	call: CallContext,
	mailboxId: string,
	needed: readonly MailboxMemberScope[],
): Promise<MemberMailboxRecord | null> {
	if (isTeamMailboxId(mailboxId)) return teamMailboxFor(call.env.DIRECTORY, mailboxId, call.caller.id, needed);
	return delegatedMailbox(call, mailboxId, needed);
}

/**
 * The mailbox of a call: the own mailbox of the caller by default, a team mailbox that the caller is a
 * member of, or the mailbox of a person who lets the caller use it. An owner or an admin can also read the
 * own mailbox of an agent, but cannot change it or send from it. This is the resource check of each mail
 * operation. The scopes of the credential decide what the caller can do, and this decides in which mailbox.
 *
 * In a team mailbox, the membership has scopes too, and in the mailbox of a person, the grant has them. The
 * call needs each mail scope of its operation there (`mailboxMemberScopes`). The contract of the operation
 * names them, so a handler cannot ask for a different scope than the invoker did. `also` names a scope that
 * one input of the operation needs more.
 */
async function openMailbox(
	call: CallContext,
	mailboxId: string | undefined,
	operation: MailOperation,
	also: readonly MailboxMemberScope[] = [],
) {
	const needed = [...new Set([...mailboxMemberScopes(operations[operation].scopes), ...also])];
	const record: MailboxRecord | MemberMailboxRecord =
		mailboxId === undefined || mailboxId === call.caller.id
			? ownMailbox(call)
			: ((await sharedMailbox(call, mailboxId, needed)) ?? (await otherMailbox(call, mailboxId, needed)));
	return { record, box: mailboxStub(call.env, record.id) };
}

/**
 * The mailbox of a different principal who gave the caller no grant. An owner or an admin can read the own
 * mailbox of an agent. Each other caller gets `forbidden`.
 */
async function otherMailbox(
	call: CallContext,
	mailboxId: string,
	needed: readonly MailboxMemberScope[],
): Promise<MailboxRecord> {
	if (!canReadAgentMailboxes(call.caller)) {
		throw new OperationError(
			"forbidden",
			"You can use only your own mailbox, the team mailboxes that you are a member of or that are open to you, and the mailboxes that their owners let you use.",
		);
	}
	const record = await agentMailboxFor(call.env.DIRECTORY, mailboxId);
	// An owner or an admin reads the mail of an agent. A change would change what the agent sees, for
	// example the read state, and a send would come from the address of the agent.
	if (needed.some((scope) => scope !== "mail.read")) {
		throw new OperationError(
			"forbidden",
			"You can read the mailbox of an agent, but you cannot change it or send from it.",
		);
	}
	return record;
}

/**
 * The approval rule of the caller as the sender of this mailbox (`identity/mail-approval.ts`). A member of a
 * team mailbox and a delegate have the rule of the membership or the grant. An agent or a service account has
 * its own rule in its own mailbox. A person has no rule in the own mailbox.
 */
function senderRule(call: CallContext, record: MailboxRecord | MemberMailboxRecord): SenderApprovalRecord {
	if ("requires_approval" in record) return record;
	const { principal } = call.caller;
	if (record.kind !== "personal" || principal.kind !== "agent") return NO_APPROVAL;
	return { requires_approval: principal.mail_approval, approved_recipients: principal.approved_recipients };
}

/** `send_approval` of the settings of a mailbox: the rule of its sender, and the copy list of an agent. */
async function sendApprovalSettings(call: CallContext, record: MailboxRecord | MemberMailboxRecord) {
	const db = call.env.DIRECTORY;
	// An owner or an admin reads the mailbox of an agent: the sender there is the agent.
	const agent = record.kind === "agent" ? await getPrincipal(db, record.id) : null;
	if (record.kind === "agent" && !agent) throw new OperationError("not_found", "No principal has that id.");
	const own = record.kind === "personal" && call.caller.principal.kind === "agent" ? call.caller.principal : agent;
	const rule = agent
		? { requires_approval: agent.mail_approval, approved_recipients: agent.approved_recipients }
		: senderRule(call, record);
	return {
		requires_approval: rule.requires_approval,
		approved_recipients: rule.approved_recipients,
		auto_cc: own ? await autoCcPeople(db, own) : [],
	};
}

/**
 * Only the owner changes the settings of the own mailbox of a person: the signature, the Screener and the
 * auto labels. A delegate changes the mail and the labels, and nothing more.
 */
function requireNotDelegate(record: MailboxRecord): void {
	if (record.kind === "delegated") {
		throw new OperationError("forbidden", "Only the owner of this mailbox can change its settings.");
	}
}

/** The delegates of the own mailbox of the caller, as the delegate operations return them. */
async function ownDelegates(call: CallContext) {
	return { delegates: await listMailboxDelegates(call.env.DIRECTORY, call.caller.id) };
}

/** Turns a refusal from the mailbox into an OperationError, and returns any other result. */
function accept<T extends object>(value: T): Exclude<T, { error: unknown }> {
	if ("error" in value) {
		const { error } = value as Refusal;
		throw new OperationError(error.code, error.message);
	}
	return value as Exclude<T, { error: unknown }>;
}

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

function auditOk(
	call: CallContext,
	mailbox: MailboxRecord,
	op: string,
	target: string,
	extra?: { outboundMode?: string; externalRecipients?: number; code?: string },
): void {
	audit({
		op,
		actor: call.caller.id,
		actorKind: call.caller.kind,
		credential: call.caller.credential,
		target,
		...(mailbox.kind === "personal" ? {} : { mailbox: mailbox.id }),
		result: "ok",
		requestId: call.requestId,
		...extra,
	});
}

/**
 * What the settings of a mailbox need to know: the settings of the organization, and whether the mailbox belongs
 * to people. The Screener applies only there, and only there can the mailbox choose its auto delete. It is false
 * for the own mailbox of an agent or a service account. A delegated mailbox is the own mailbox of a person.
 */
async function settingsContext(call: CallContext, record: MailboxRecord) {
	const ofPeople =
		record.kind === "team" ||
		record.kind === "delegated" ||
		(record.kind === "personal" && call.caller.kind === "human");
	const org = await readOrgSettings(call.env.DIRECTORY);
	const screener: ScreenerContext = { orgDefault: org.screener.default_enabled, eligible: ofPeople };
	return { ofPeople, org, screener };
}

/** The settings of a mailbox, as the operations return them. */
async function toMailboxSettings(
	call: CallContext,
	record: MailboxRecord | MemberMailboxRecord,
	settings: StoredMailboxSettings,
	context: Awaited<ReturnType<typeof settingsContext>>,
) {
	const { enabled, days } = context.org.auto_delete;
	return {
		mailbox_id: record.id,
		signature: settings.signature,
		screener: {
			mode: settings.screener,
			org_default: context.screener.orgDefault,
			enabled: screenerEnabled(settings.screener, context.screener),
		},
		auto_delete: {
			...settings.autoDelete,
			org_default: { enabled, days },
			can_override: canOverrideAutoDelete(context.org.auto_delete, context.ofPeople),
			effective_days: autoDeleteDays(settings.autoDelete, context.org.auto_delete, context.ofPeople),
		},
		send_approval: await sendApprovalSettings(call, record),
	};
}

/** Only an owner or an admin reads or changes the mail settings of the organization. Never an agent. */
function requireAdmin(call: CallContext, action: string): void {
	if (!isAdmin(call.caller)) throw new OperationError("forbidden", `Only owners and admins can ${action}.`);
}

function toScreenerSender(record: ScreenerSenderRecord) {
	return {
		address: record.address,
		name: record.name,
		status: record.status,
		messages_held: record.messagesHeld,
		first_seen_at: iso(record.firstSeenAt),
		latest: record.latest
			? {
					thread_id: record.latest.threadId,
					message_id: record.latest.messageId,
					subject: record.latest.subject,
					snippet: record.latest.snippet,
					received_at: iso(record.latest.receivedAt),
					has_attachments: record.latest.hasAttachments,
				}
			: null,
		decided_at: record.decidedAt === null ? null : iso(record.decidedAt),
		decided_by: record.decidedBy,
		untrusted: true as const,
	};
}

/**
 * An owner or an admin who reads the mail of an agent gets an audit line, so the operator can see who
 * read what. Reads in the own mailbox and in team mailboxes get no line.
 */
function auditAgentRead(call: CallContext, mailbox: MailboxRecord, op: string, target: string): void {
	if (mailbox.kind === "agent") auditOk(call, mailbox, op, target);
}

/**
 * Sanitizes the HTML of one message. A message that the sanitizer cannot read loses its HTML (the
 * plain text stays), so one hostile message can never make its whole thread unreadable.
 */
async function safeHtml(stored: StoredMessage): Promise<{ html: string; remoteImagesBlocked: number } | null> {
	if (stored.html === null) return null;
	try {
		return await sanitizeHtml(stored.html);
	} catch (error) {
		log("warn", "message HTML could not be sanitized; it is left out", {
			messageId: stored.id,
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

async function toMessage(stored: StoredMessage): Promise<Message> {
	const html = await safeHtml(stored);
	const external = stored.origin === "external";
	const auth = stored.authentication;
	return {
		id: stored.id,
		thread_id: stored.threadId,
		message_id_header: stored.messageIdHeader,
		from: stored.from,
		to: stored.to,
		cc: stored.cc,
		bcc: stored.origin === "sent" ? stored.bcc : [],
		reply_to: stored.replyTo,
		subject: stored.subject,
		date: iso(stored.sentDate),
		received_at: iso(stored.internalDate),
		label_ids: stored.labels,
		auto_label_ids: stored.autoLabels,
		snippet: stored.snippet,
		origin: stored.origin,
		untrusted: external,
		authentication: external && auth ? { spf: auth.spf, dkim: auth.dkim, dmarc: auth.dmarc } : null,
		sender_verification: external ? senderVerification(auth, stored.from?.address) : null,
		body: {
			// When the HTML cannot be sanitized and the message has no text part, a text form keeps it readable.
			text: stored.text ?? (html === null && stored.html !== null ? htmlToText(stored.html) : null),
			html: html?.html ?? null,
			remote_images_blocked: html?.remoteImagesBlocked ?? 0,
			truncated: stored.truncated,
			omitted: stored.omitted,
		},
		attachments: stored.attachments.map((a) => ({
			index: a.index,
			filename: a.filename,
			mime_type: a.mimeType,
			size: a.size,
			inline: a.inline,
		})),
		delivery: stored.delivery,
		sent_by: stored.sentBy,
		approved_by: stored.approval?.by ?? null,
		approved_at: stored.approval ? iso(stored.approval.at) : null,
		approval_action: stored.approval?.action ?? null,
		edited: stored.approval?.edited ?? false,
	};
}

/**
 * The recipients that the outbound policy of the caller refuses, in lowercase. Empty for a person. The
 * policy belongs to the agent, not to the mailbox: it also applies to mail from a team mailbox, so a
 * team mailbox never widens what an agent can reach.
 */
function blockedRecipients(call: CallContext, recipients: Recipient[]): string[] {
	const external = recipients.filter((r) => r.kind === "external").map((r) => r.address.toLowerCase());
	return deniedOutboundAddresses(call.caller.principal, external);
}

export const mailHandlers: Pick<HandlerMap<CallContext>, MailOperation | DraftOperation> = {
	...webhookHandlers,
	...draftHandlers,

	async "mail.list_mailboxes"(call) {
		const [teams, delegated, agents] = await Promise.all([
			teamMailboxesOf(call.env.DIRECTORY, call.caller.id),
			delegatedMailboxesOf(call.env.DIRECTORY, call.caller.id),
			canReadAgentMailboxes(call.caller) ? agentMailboxes(call.env.DIRECTORY) : [],
		]);
		// A person can do each thing in their own mailbox. An agent or a service account can do what its account
		// scopes allow there. In a team mailbox, the membership decides for each principal.
		const own =
			call.caller.principal.kind === "agent"
				? MAILBOX_MEMBER_SCOPES.filter((scope) => call.caller.scopes.has(scope))
				: [...MAILBOX_MEMBER_SCOPES];
		const mailboxes = [
			{ ...ownMailbox(call), service: call.caller.kind === "service", scopes: own },
			...teams.map((mailbox) => ({ ...mailbox, service: false })),
			// The mailbox of each person who lets the caller use it. The grant decides, as a membership does.
			...delegated.map((mailbox) => ({ ...mailbox, service: false })),
			// An owner or an admin can read the mailbox of an agent or a service account, and nothing more.
			...agents.map((mailbox) => ({ ...mailbox, scopes: ["mail.read"] })),
		];
		// The aliases are the other addresses that the caller can send from. So only a mailbox with mail.send
		// lists them, and only for a credential that mail.send accepts there. The mailbox of an agent never has
		// mail.send here.
		const canSend = (mailbox: { id: string; scopes: readonly string[] }) =>
			mailbox.scopes.includes("mail.send") && holdsForResource(call.caller, "mail.send", mailbox.id !== call.caller.id);
		const aliases = await aliasesOfMailboxes(
			call.env.DIRECTORY,
			mailboxes.filter(canSend).map((mailbox) => mailbox.id),
		);
		return {
			mailboxes: mailboxes.map((mailbox) => ({
				...mailbox,
				aliases: canSend(mailbox) ? (aliases.get(mailbox.id) ?? []) : [],
			})),
		};
	},

	// The delegates of the own mailbox of a person. The operations take no mailbox_id: only the owner of a
	// mailbox reads and changes its delegates, never an owner or an admin for a different person.
	async "mail.list_delegates"(call) {
		return ownDelegates(call);
	},

	async "mail.set_delegate"(call, input) {
		const { DIRECTORY } = call.env;
		const ownerId = call.caller.id;
		if (input.principal_id === ownerId) {
			throw new OperationError("invalid", "You use your own mailbox without a grant.");
		}
		// A credential cannot give a scope that it does not hold, so a narrow token cannot give more than it can do.
		const notHeld = input.scopes.filter((scope) => !call.caller.scopes.has(scope));
		if (notHeld.length > 0) {
			throw new OperationError(
				"forbidden",
				`Your credential does not hold ${notHeld.join(", ")}, so it cannot give it.`,
			);
		}
		const target = await getPrincipal(DIRECTORY, input.principal_id);
		if (!target) throw new OperationError("not_found", "No principal has that id.");
		const before = (await listMailboxDelegates(DIRECTORY, ownerId)).find(
			(delegate) => delegate.principal_id === target.id,
		);
		const rule = { requires_approval: input.requires_approval, approved_recipients: input.approved_recipients };
		if (!(await setMailboxDelegate(DIRECTORY, ownerId, target.id, input.scopes, rule))) {
			// A delegate always has a row, so only a new delegate can find the list full, or be deleted during the call.
			if (!(await getPrincipal(DIRECTORY, target.id))) {
				throw new OperationError("not_found", "No principal has that id.");
			}
			throw new OperationError("invalid", `A mailbox can have at most ${MAILBOX_DELEGATE_LIMITS.delegates} delegates.`);
		}
		const result = await ownDelegates(call);
		const now = result.delegates.find((delegate) => delegate.principal_id === target.id);
		const stored = now?.scopes ?? [];
		// A call that changes nothing writes no line, so a script can send the wanted delegates again.
		if (!before || before.scopes.join(",") !== stored.join(",")) {
			auditOk(call, ownMailbox(call), "mail.set_delegate", `${target.id}:${stored.join(",")}`);
			recordServiceMemberships(call, [target.id], "mail.set_delegate", ownerId);
		}
		// A change of the approval rule gets its own line. The line never holds an address.
		if (
			now &&
			(now.requires_approval !== (before?.requires_approval ?? false) ||
				now.approved_recipients.join(",") !== (before?.approved_recipients ?? []).join(","))
		) {
			auditOk(call, ownMailbox(call), "mail.set_delegate", target.id, {
				code: `approval_${now.requires_approval ? "on" : "off"}:approved_${now.approved_recipients.length}`,
			});
		}
		return result;
	},

	async "mail.remove_delegate"(call, input) {
		if (await removeMailboxDelegate(call.env.DIRECTORY, call.caller.id, input.principal_id)) {
			auditOk(call, ownMailbox(call), "mail.remove_delegate", input.principal_id);
			recordServiceMemberships(call, [input.principal_id], "mail.remove_delegate", call.caller.id);
		}
		return ownDelegates(call);
	},

	// The settings of a person live in their own mailbox. These operations take no mailbox_id, so a member
	// of a team mailbox never changes the settings of the other members.
	async "mail.get_settings"(call) {
		return mailboxStub(call.env, call.caller.id).settings();
	},

	async "mail.update_settings"(call, input) {
		let defaultFrom: SettingsPatch["default_from"];
		if (input.default_from) {
			const { mailbox_id: mailboxId } = input.default_from;
			const own = (id: string) => id === call.caller.id;
			// The same id means the address of the mailbox itself, which is the default.
			const fromId = input.default_from.from_mailbox_id === mailboxId ? null : input.default_from.from_mailbox_id;
			// A removal needs no membership and no grant, so a person can remove a setting after the access ended.
			// The web app composes in the own mailbox, in a team mailbox or in a delegated mailbox. Nobody writes
			// from the mailbox of an agent, and the mailbox of a person who gave no grant is private.
			if (fromId !== null) {
				if (!own(mailboxId) && !(await sharedMailbox(call, mailboxId, ["mail.read"]))) {
					throw new OperationError(
						"invalid",
						"The mailbox in default_from must be your own mailbox, a team mailbox that you are a member of or a mailbox that its owner lets you use.",
					);
				}
				if (!own(fromId) && !(await sharedMailbox(call, fromId, ["mail.send"]))) {
					throw new OperationError(
						"invalid",
						"You can send only from your own address, from the address of a team mailbox that you are a member of and from the address of a mailbox that its owner lets you send from.",
					);
				}
			}
			defaultFrom = { mailbox_id: mailboxId, from_mailbox_id: fromId };
		}
		return mailboxStub(call.env, call.caller.id).updateSettings({ sidebar: input.sidebar, default_from: defaultFrom });
	},

	// The settings of a mailbox live in that mailbox, so the members of a team mailbox share them.
	async "mail.get_mailbox_settings"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.get_mailbox_settings");
		// No audit line, as for mail.get_profile: the settings hold no mail content.
		const [settings, context] = await Promise.all([box.mailboxSettings(), settingsContext(call, record)]);
		return toMailboxSettings(call, record, settings, context);
	},

	async "mail.update_mailbox_settings"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.update_mailbox_settings");
		requireNotDelegate(record);
		// The members of a team mailbox share its signature, and the web composer adds it to the mail of each
		// person. An agent that a message tricks could put text into that mail, so only people change it there.
		if (call.caller.kind !== "human" && record.kind !== "personal") {
			throw new OperationError(
				"forbidden",
				"An agent or a service account can change only the settings of its own mailbox.",
			);
		}
		const context = await settingsContext(call, record);
		// The mailbox of an agent has no Screener: nobody but the agent could decide there, from untrusted mail.
		if (input.screener !== undefined && !context.ofPeople) {
			throw new OperationError("forbidden", "The Screener is for the mailboxes of people and for team mailboxes.");
		}
		// An agent never changes its own policy. With auto delete, it could also erase its own trail sooner.
		if (input.auto_delete !== undefined && !context.ofPeople) {
			throw new OperationError(
				"forbidden",
				"The mailbox of an agent or a service account always follows the auto delete setting of the organization.",
			);
		}
		if (input.auto_delete !== undefined && !context.org.auto_delete.allow_override) {
			throw new OperationError(
				"forbidden",
				"The organization does not let a mailbox choose its auto delete setting. An owner or an admin can permit it in Admin › Mail.",
			);
		}
		const autoDelete = input.auto_delete && { mode: input.auto_delete.mode, days: input.auto_delete.days ?? null };
		const settings = await box.updateMailboxSettings(
			{ signature: input.signature, screener: input.screener, autoDelete },
			context.screener,
		);
		// The line names the mailbox only. It never holds the signature.
		const codes = [
			...(input.screener === undefined ? [] : [`screener_${input.screener}`]),
			...(autoDelete ? [`auto_delete_${autoDelete.days ?? autoDelete.mode}`] : []),
		];
		auditOk(
			call,
			record,
			"mail.update_mailbox_settings",
			record.id,
			codes.length === 0 ? undefined : { code: codes.join(",") },
		);
		return toMailboxSettings(call, record, settings, context);
	},

	async "mail.get_org_settings"(call) {
		requireAdmin(call, "read the mail settings of the organization");
		return readOrgSettings(call.env.DIRECTORY);
	},

	async "mail.update_org_settings"(call, input) {
		requireAdmin(call, "change the mail settings of the organization");
		const settings = await updateOrgSettings(call.env.DIRECTORY, input, Date.now());
		// One audit line for each setting in the request.
		const auditSetting = (target: string, code: string) =>
			audit({
				op: "mail.update_org_settings",
				actor: call.caller.id,
				actorKind: call.caller.kind,
				credential: call.caller.credential,
				target,
				code,
				result: "ok",
				requestId: call.requestId,
			});
		if (input.screener) auditSetting("screener", settings.screener.default_enabled ? "on" : "off");
		if (input.address_format) {
			auditSetting("address_format", settings.address_format.enabled ? settings.address_format.format : "off");
		}
		if (input.pending_drafts) auditSetting("pending_drafts", String(settings.pending_drafts.expire_days));
		if (input.auto_delete) {
			const { enabled, days, allow_override } = settings.auto_delete;
			auditSetting("auto_delete", `${enabled ? days : "off"}${allow_override ? ",override" : ""}`);
		}
		return settings;
	},

	async "mail.list_screener"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.list_screener");
		const page = accept(
			await box.listScreener({
				status: input.status,
				cursor: input.cursor ?? null,
				limit: input.limit ?? DEFAULT_PAGE,
			}),
		);
		auditAgentRead(call, record, "mail.list_screener", record.id);
		return { senders: page.senders.map(toScreenerSender), next_cursor: page.nextCursor };
	},

	async "mail.screen_sender"(call, input) {
		// The contract lets only people call it. In the mailbox of an agent, openMailbox refuses a change.
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.screen_sender");
		const { principal } = call.caller;
		const result = await box.screenSender({
			address: input.address,
			decision: input.decision,
			by: { principal_id: principal.id, kind: "human", display_name: principal.display_name },
			dryRun: input.dry_run,
			now: Date.now(),
		});
		// The line names the mailbox and the decision. The address of the sender stays out of the log.
		if (!input.dry_run) auditOk(call, record, "mail.screen_sender", record.id, { code: input.decision });
		return result;
	},

	async "mail.get_auto_labels"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.get_auto_labels");
		const [settings, reason] = await Promise.all([box.autoLabelSettings(), autoLabelUnavailableReason(call.env)]);
		auditAgentRead(call, record, "mail.get_auto_labels", record.id);
		return { mailbox_id: record.id, ...settings, available: reason === null, unavailable_reason: reason };
	},

	async "mail.update_auto_labels"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.update_auto_labels");
		requireNotDelegate(record);
		const settings = accept(await box.updateAutoLabels(record.id, { enabled: input.enabled, labels: input.labels }));
		auditOk(call, record, "mail.update_auto_labels", record.id);
		const reason = await autoLabelUnavailableReason(call.env);
		return { mailbox_id: record.id, ...settings, available: reason === null, unavailable_reason: reason };
	},

	async "mail.create_auto_label"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.create_auto_label");
		requireNotDelegate(record);
		const settings = accept(
			await box.createAutoLabel(record.id, {
				name: input.name,
				description: input.description,
				skipInbox: input.skip_inbox,
			}),
		);
		auditOk(call, record, "mail.create_auto_label", record.id);
		const reason = await autoLabelUnavailableReason(call.env);
		return { mailbox_id: record.id, ...settings, available: reason === null, unavailable_reason: reason };
	},

	async "mail.delete_auto_label"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.delete_auto_label");
		requireNotDelegate(record);
		const result = accept(await box.deleteAutoLabel(record.id, input.auto_label_id));
		auditOk(call, record, "mail.delete_auto_label", input.auto_label_id);
		return result;
	},

	async "mail.run_auto_labels"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.run_auto_labels");
		if ((await autoLabelUnavailableReason(call.env)) !== null) {
			throw new OperationError("conflict", "An owner or an admin must turn on AI and inbox auto labels first.");
		}
		const result = accept(await box.runAutoLabels(record.id, record.address, input.limit, input.dry_run));
		if (!input.dry_run) auditOk(call, record, "mail.run_auto_labels", record.id);
		return result;
	},

	async "mail.get_signin_codes"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.get_signin_codes");
		const [settings, reason] = await Promise.all([box.signinCodeSettings(), signinCodeUnavailableReason(call.env)]);
		auditAgentRead(call, record, "mail.get_signin_codes", record.id);
		return { mailbox_id: record.id, ...settings, available: reason === null, unavailable_reason: reason };
	},

	async "mail.update_signin_codes"(call, input) {
		// The contract lets only people call it, so an agent cannot turn on a feature that reads its mail.
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.update_signin_codes");
		requireNotDelegate(record);
		const settings = await box.updateSigninCodes(record.id, input.enabled);
		auditOk(call, record, "mail.update_signin_codes", record.id, { code: input.enabled ? "on" : "off" });
		const reason = await signinCodeUnavailableReason(call.env);
		return { mailbox_id: record.id, ...settings, available: reason === null, unavailable_reason: reason };
	},

	async "mail.get_profile"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.get_profile");
		const profile = await box.profile();
		return {
			mailbox_id: record.id,
			kind: record.kind,
			address: record.address,
			display_name: record.display_name,
			mail_domains: [...(await mailDomains(call.env.DIRECTORY))],
			...profile,
		};
	},

	async "mail.list_labels"(call, input) {
		const { box } = await openMailbox(call, input.mailbox_id, "mail.list_labels");
		return { labels: await box.listLabels() };
	},

	async "mail.get_inbox_splits"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.get_inbox_splits");
		// As mail.list_labels: the web app polls it, and it returns no mail content, so it writes no audit line.
		return { mailbox_id: record.id, ...(await box.inboxSplits()) };
	},

	async "mail.update_inbox_splits"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.update_inbox_splits");
		requireNotDelegate(record);
		// The members of a team mailbox share its splits, so only people change them there.
		if (call.caller.kind !== "human" && record.kind !== "personal") {
			throw new OperationError(
				"forbidden",
				"An agent or a service account can change only the splits of its own mailbox.",
			);
		}
		const result = accept(await box.updateInboxSplits(input.label_ids));
		auditOk(call, record, "mail.update_inbox_splits", record.id);
		return { mailbox_id: record.id, ...result };
	},

	async "mail.create_label"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.create_label");
		const label = accept(await box.createLabel(input.name));
		auditOk(call, record, "mail.create_label", label.id);
		return label;
	},

	async "mail.delete_label"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.delete_label");
		const result = accept(await box.deleteLabel(input.label_id));
		auditOk(call, record, "mail.delete_label", input.label_id);
		return result;
	},

	async "mail.list_threads"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.list_threads");
		if (input.split !== undefined && input.query !== undefined) {
			throw new OperationError("invalid", "Set query or split, not both.");
		}
		const query = input.query ?? DEFAULT_QUERY;
		const now = Date.now();
		// "me" in a search is the mailbox: in a team mailbox, from:me finds mail from the team address.
		const self = [record.address];
		try {
			// Fails fast here with a clear error. The mailbox compiles the same query again.
			compileQuery(parseQuery(query), { self, now });
		} catch (error) {
			if (error instanceof QueryError) throw new OperationError("invalid", error.message);
			throw error;
		}
		const result = accept(
			await box.listThreads({
				query,
				split: input.split ?? null,
				cursor: input.cursor ?? null,
				limit: input.limit ?? DEFAULT_PAGE,
				self,
				now,
			}),
		);
		// The query can hold private words, so the audit line names the mailbox only.
		auditAgentRead(call, record, "mail.list_threads", record.id);
		// A stored code shows only while the organization lets the feature run. The mailbox knows only its own
		// setting, so the Worker checks the organization, and only for a page that has a code.
		const codes =
			result.threads.some((thread) => thread.signinCode !== null) &&
			(await signinCodeUnavailableReason(call.env)) === null;
		return {
			threads: result.threads.map((thread) => ({
				id: thread.id,
				subject: thread.subject,
				snippet: thread.snippet,
				participants: thread.participants,
				message_count: thread.messageCount,
				unread: thread.labels.includes("UNREAD"),
				starred: thread.labels.includes("STARRED"),
				has_attachments: thread.hasAttachments,
				label_ids: thread.labels,
				auto_label_ids: thread.autoLabels,
				last_message_at: iso(thread.lastMessageAt),
				snoozed_until: thread.snoozedUntil === null ? null : iso(thread.snoozedUntil),
				untrusted: thread.untrusted,
				signin_code:
					codes && thread.signinCode
						? {
								code: thread.signinCode.code,
								message_id: thread.signinCode.messageId,
								expires_at: iso(thread.signinCode.expiresAt),
							}
						: null,
			})),
			next_cursor: result.nextCursor,
		};
	},

	async "mail.get_thread"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.get_thread");
		const thread = await box.getThread(input.thread_id);
		if (!thread) throw new OperationError("not_found", "No thread has that id.");
		auditAgentRead(call, record, "mail.get_thread", input.thread_id);
		const messages = await Promise.all(thread.messages.map(toMessage));
		const labelIds = [...new Set(messages.flatMap((m) => m.label_ids))];
		return {
			id: thread.id,
			subject: thread.subject,
			label_ids: labelIds,
			// A label of the thread is an auto label when auto labels applied it to each message that has it.
			auto_label_ids: labelIds.filter((id) =>
				messages.every((m) => !m.label_ids.includes(id) || m.auto_label_ids.includes(id)),
			),
			snoozed_until: thread.snoozedUntil === null ? null : iso(thread.snoozedUntil),
			untrusted: messages.some((m) => m.untrusted),
			messages,
		};
	},

	async "mail.get_message"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.get_message");
		const stored = await box.getMessage(input.message_id);
		if (!stored) throw new OperationError("not_found", "No message has that id.");
		auditAgentRead(call, record, "mail.get_message", input.message_id);
		return toMessage(stored);
	},

	async "mail.modify_threads"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.modify_threads");
		const result = accept(
			await box.modifyThreads({
				threadIds: input.thread_ids,
				add: input.add_label_ids,
				remove: input.remove_label_ids,
				dryRun: input.dry_run,
				// Auto labels learn from the changes of a person only.
				learn: call.caller.kind === "human",
			}),
		);
		if (!input.dry_run) auditOk(call, record, "mail.modify_threads", input.thread_ids.join(","));
		return result;
	},

	async "mail.snooze_threads"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.snooze_threads");
		const result = accept(await box.snoozeThreads({ threadIds: input.thread_ids, until: Date.parse(input.until) }));
		auditOk(call, record, "mail.snooze_threads", input.thread_ids.join(","));
		return { threads_changed: result.threads_changed, until: iso(result.until) };
	},

	async "mail.send"(call, input) {
		// A reply reads the message that it answers: its subject and its references go into the new message.
		// So a reply needs mail.read too, or a send would show mail that the caller cannot read. A member of a
		// team mailbox needs it in the membership, and a delegate needs it in the grant. The credential needs it
		// too, except for an agent in a team mailbox or in the mailbox of a person, where the membership or the
		// grant alone decides.
		const replyScopes: MailboxMemberScope[] = input.reply_to_message_id ? ["mail.read"] : [];
		const shared = input.mailbox_id !== undefined && input.mailbox_id !== call.caller.id;
		const missing = replyScopes.filter((scope) => !holdsForResource(call.caller, scope, shared));
		if (missing.length > 0) {
			throw new OperationError(
				"forbidden",
				`A reply reads the message that it answers. The credential does not have the scope ${missing.join(", ")}.`,
			);
		}
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.send", replyScopes);
		// The idempotency key is bound to the request, so a reused key with another message is a conflict.
		// on_policy_block is not a part of the message, so the hash is the same as before the parameter.
		const { idempotency_key: _key, on_policy_block: onPolicyBlock, ...request } = input;
		const requestHash = await sha256Hex(JSON.stringify(request));
		// The members of a team mailbox share its key store, and a delegate shares the key store of the owner.
		// Each key belongs to its caller there, so the key of one caller can never return or block the send of
		// a different caller. The owner of a mailbox keeps the plain key in the own mailbox.
		const idempotencyKey =
			input.idempotency_key === undefined
				? null
				: record.kind === "personal"
					? input.idempotency_key
					: `${call.caller.id}:${input.idempotency_key}`;
		if (idempotencyKey) {
			const earlier = await box.idempotentResult(idempotencyKey, requestHash);
			if (earlier) {
				const known = accept(earlier);
				if ("draft" in known) return pendingApproval(call, known.draft);
				return { status: "sent" as const, ...known.sent };
			}
		}
		const fromAddress = await fromAddressOf(call.env.DIRECTORY, record, input.from_address);
		let recipients = await resolveRecipients(call.env, record.id, [...input.to, ...input.cc, ...input.bcc]);
		const { principal } = call.caller;
		// One refused recipient holds the message: a send is never split.
		const blocked = blockedRecipients(call, recipients);
		// The approval rule of the mailbox for this sender. Mail to the mailbox itself never leaves it, so the
		// rule does not hold it. One recipient that is not approved holds the message.
		const rule = senderRule(call, record);
		const approved = new Set(rule.approved_recipients);
		const unapproved = rule.requires_approval
			? recipients
					.filter((recipient) => !recipient.self)
					.map((recipient) => recipient.address.toLowerCase())
					.filter((address) => !approved.has(address))
			: [];
		// The people of the mailbox decide for its rule, and their decision also replaces the outbound policy.
		const heldBy = unapproved.length > 0 ? "mailbox" : blocked.length > 0 ? "policy" : null;
		if (heldBy !== null && onPolicyBlock === "fail") {
			throw new OperationError(
				"policy_denied",
				blocked.length > 0 ? outboundPolicyDenial(outboundMode(principal), blocked) : approvalRuleDenial(unapproved),
			);
		}

		let reply: Awaited<ReturnType<typeof box.getReplyContext>> = null;
		if (input.reply_to_message_id) {
			reply = await box.getReplyContext(input.reply_to_message_id);
			if (!reply) throw new OperationError("not_found", "No message has the id in reply_to_message_id.");
		}
		// An agent or a service account that sends from its own mailbox with no approval gives a copy to each
		// person of its copy list. A message that waits gets no copy: a person examines it.
		let cc = input.cc;
		if (heldBy === null && principal.kind === "agent" && record.kind === "personal") {
			const known = new Set(recipients.map((recipient) => recipient.address.toLowerCase()));
			// The copies never take the message over the limit of the recipients.
			const copies = (await autoCcPeople(call.env.DIRECTORY, principal))
				.map((person) => person.address)
				.filter((address) => !known.has(address.toLowerCase()))
				.slice(0, Math.max(0, MAIL_LIMITS.recipients - recipients.length));
			if (copies.length > 0) {
				cc = [...input.cc, ...copies];
				recipients = await resolveRecipients(call.env, record.id, [...input.to, ...cc, ...input.bcc]);
			}
		}
		const content = {
			to: input.to,
			cc,
			subject: subjectOf(input.subject, reply),
			text: input.text,
			html: input.html,
			attachments: input.attachments,
		};
		// The same check for a message that waits and for a message that goes out now: a draft that waits is
		// a message that Asterra can send.
		const sender = { address: fromAddress, display_name: record.display_name };
		const composed = composeOutgoing(sender, content, recipients, reply, principal.kind === "agent");
		if (heldBy !== null) {
			return holdForApproval(call, {
				record,
				content,
				fromAddress: fromAddress === record.address ? null : fromAddress,
				bcc: input.bcc,
				replyToMessageId: input.reply_to_message_id ?? null,
				blocked,
				heldBy,
				unapproved,
				idempotencyKey,
				clientKey: input.idempotency_key ?? null,
				requestHash,
				// A removal of the member or the delegate while the handler works stops the draft, as it stops a send.
				recheck: async () => {
					if (record.kind !== "team" && record.kind !== "delegated") return;
					if (!(await sharedMailbox(call, record.id, ["mail.send", ...replyScopes]))) {
						throw new OperationError("forbidden", "The owner of this mailbox removed your access to it.");
					}
				},
			});
		}
		const { messageId } = composed;
		const now = composed.date;
		const { contentHash, rawKey, parsed } = await storeOutgoing(call.env, record.id, composed.bytes);
		const bytes = composed.bytes;
		const sendInput: SendInput = {
			messageId,
			idempotencyKey,
			requestHash,
			contentHash,
			rawKey,
			size: bytes.byteLength,
			internalDate: now.getTime(),
			parsed,
			bcc: input.bcc.map((address) => ({ name: null, address: normalizeCase(address) })),
			replyThreadId: reply?.threadId ?? null,
			recipients,
			sentBy: { principal_id: principal.id, kind: principal.kind, display_name: principal.display_name },
			// A send that screens a sender in is a decision, so it needs what mail.screen_sender needs: a person
			// with mail.modify in the credential. The check of the membership or the grant is below.
			mayScreen: call.caller.kind === "human" && call.caller.scopes.has("mail.modify"),
		};
		// A send has slow steps: it resolves the recipients, composes the message and writes it to R2. An
		// admin can remove the member in that time, and the owner of a mailbox can remove the delegate. So the
		// handler checks the membership or the grant again, just before the mailbox stores the message. This
		// check and the store are not one transaction: a removal between them is too late to stop this send.
		if (record.kind === "team" || record.kind === "delegated") {
			try {
				const member = await sharedMailbox(call, record.id, ["mail.send", ...replyScopes]);
				if (!member) {
					throw new OperationError("forbidden", "The owner of this mailbox removed your access to it.");
				}
				sendInput.mayScreen = sendInput.mayScreen === true && member.scopes.includes("mail.modify");
			} catch (error) {
				// No message references this attempt's object.
				await call.env.BLOBS.delete(rawKey);
				throw error;
			}
		}
		// The raw object belongs to this attempt only: its key comes from bytes with a new Message-ID.
		// When the mailbox answers that the key was used, no message references the object, so delete it.
		// After an error the mailbox can still have committed, so the object stays: a dangling reference
		// would lose mail, and an orphan only costs storage until blob GC exists.
		const answer = await box.send(sendInput);
		if ("error" in answer) {
			// No message references this attempt's object.
			await call.env.BLOBS.delete(rawKey);
			return accept(answer);
		}
		const sent = answer;
		if (sent.duplicate) await call.env.BLOBS.delete(rawKey);
		else if (principal.kind === "agent") {
			auditOk(call, record, "mail.send", sent.result.message_id, {
				outboundMode: outboundMode(principal),
				externalRecipients: recipients.filter((recipient) => recipient.kind === "external").length,
			});
		} else auditOk(call, record, "mail.send", sent.result.message_id);
		// Each sender that the send screened in gets the line of a decision. The line never holds the address.
		for (let n = 0; n < sent.screenedIn; n++) auditOk(call, record, "mail.screen_sender", record.id, { code: "in" });
		return { status: "sent" as const, ...sent.result };
	},

	async "mail.suggest_recipients"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.suggest_recipients");
		const recipients = await box.suggestRecipients(input.query ?? "", input.limit ?? DEFAULT_SUGGESTIONS);
		// The addresses tell to whom the agent writes, so a read by an owner or an admin gets a line. The query
		// can hold a private address, so the line names the mailbox only, as for mail.list_threads.
		auditAgentRead(call, record, "mail.suggest_recipients", record.id);
		return {
			recipients: recipients.map((recipient) => ({
				address: recipient.address,
				times_sent: recipient.times_sent,
				last_sent_at: iso(recipient.last_sent_at),
			})),
		};
	},

	async "mail.get_attachment"(call, input) {
		const { record, box } = await openMailbox(call, input.mailbox_id, "mail.get_attachment");
		const source = await box.getAttachmentSource(input.message_id);
		if (!source) throw new OperationError("not_found", "No message has that id.");
		const meta = source.attachments[input.index];
		if (!meta) throw new OperationError("not_found", "The message has no attachment with that index.");
		if (meta.size > MAIL_LIMITS.attachmentDownloadBytes) {
			throw new OperationError("payload_too_large", "The attachment is too large to return.");
		}
		const object = await call.env.BLOBS.get(source.rawKey);
		if (!object) throw new Error("the raw message is missing from R2");
		const attachment = await readAttachment(await object.arrayBuffer(), input.index);
		if (!attachment) throw new OperationError("not_found", "The message has no attachment with that index.");
		auditAgentRead(call, record, "mail.get_attachment", `${input.message_id}/${input.index}`);
		return {
			filename: attachment.filename,
			mime_type: attachment.mimeType,
			size: attachment.content.byteLength,
			untrusted: source.origin === "external",
			content_base64: bytesToBase64(attachment.content),
		};
	},
};

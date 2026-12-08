import {
	DIRECTORY_LIMITS,
	type DraftApprover,
	type DraftHold,
	type DraftLogEntry,
	MAIL_APPROVAL_LIMITS,
	MAIL_LIMITS,
	operations,
	type PendingApprovalResult,
	type PendingDraft,
	type Scope,
} from "@asterra/contracts";
import {
	addApprovedRecipients,
	allowOutboundAddresses,
	type CallContext,
	canManageAgent,
	delegatedMailboxFor,
	domainOf,
	fromAddressOf,
	getMailbox,
	getPrincipal,
	isAdmin,
	isTeamMailboxId,
	type MailboxRecord,
	type PrincipalRecord,
	senderApproval,
	teamMailboxMemberScopes,
} from "../../identity/index.ts";
import {
	audit,
	base64ToBytes,
	bytesToBase64,
	decodeCursor,
	encodeCursor,
	type HandlerMap,
	log,
	newId,
	OperationError,
} from "../../platform/index.ts";
import { mailboxStub } from "../delivery.ts";
import type { Refusal } from "../mailbox.ts";
import { pendingDraftLifeMs } from "../org-settings.ts";
import { outboundMode, outboundPolicyDenial } from "../outbound.ts";
import { composeOutgoing, normalizeCase, type OutgoingContent, resolveRecipients, storeOutgoing } from "../outgoing.ts";
import { sanitizeHtml } from "../sanitize.ts";
import { snippetOf } from "../threading.ts";
import { approvalActivityId, forgetApproval, principalStub } from "./approvals.ts";
import {
	approversOf,
	canDecideDraft,
	countDraftsOfAgentSince,
	countWaitingDraftsOfAgent,
	type DraftIndexRow,
	draftIndexRow,
	listDraftLog,
	recipientsOfLog,
	waitingDraftsFor,
	waitingDraftsOfAgent,
} from "./directory.ts";
import {
	type DraftBody,
	type DraftEventRecord,
	type DraftRecord,
	draftBodyKey,
	TOO_MANY_DRAFTS_TEXT,
} from "./store.ts";

export type DraftOperation =
	| "mail.list_pending_drafts"
	| "mail.get_pending_draft"
	| "mail.get_pending_draft_attachment"
	| "mail.cancel_pending_draft"
	| "mail.approve_draft"
	| "mail.reject_draft"
	| "mail.list_draft_log";

const NO_DRAFT = "No pending draft has that id.";

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

/** Turns a refusal from the mailbox into an OperationError, and returns any other result. */
function accept<T extends object>(value: T): Exclude<T, { error: unknown }> {
	if ("error" in value) {
		const { error } = value as Refusal;
		throw new OperationError(error.code, error.message);
	}
	return value as Exclude<T, { error: unknown }>;
}

function toPendingDraft(draft: DraftRecord): PendingDraft {
	return {
		id: draft.id,
		mailbox_id: draft.mailboxId,
		status: draft.status,
		agent: draft.agent,
		held_by: draft.heldBy,
		to: draft.to,
		cc: draft.cc,
		bcc: draft.bcc,
		subject: draft.subject,
		snippet: draft.snippet,
		attachments: draft.attachments,
		reply_to_message_id: draft.replyToMessageId,
		blocked_recipients: draft.blocked,
		unapproved_recipients: draft.unapproved,
		created_at: iso(draft.createdAt),
		expires_at: iso(draft.expiresAt),
		decided_at: draft.decidedAt === null ? null : iso(draft.decidedAt),
		decided_by: draft.decidedBy,
		approval_action: draft.approvalAction,
		reason: draft.reason,
		edited: draft.edited,
		message_id: draft.messageId,
		untrusted: true,
	};
}

function toLogEntry(draft: Pick<DraftRecord, "mailboxId" | "agent">, event: DraftEventRecord): DraftLogEntry {
	return {
		id: event.id,
		draft_id: event.draftId,
		mailbox_id: draft.mailboxId,
		agent_id: draft.agent.principal_id,
		action: event.action,
		actor: event.actor,
		at: iso(event.at),
		recipients: event.recipients,
		reason: event.reason,
	};
}

/** The line of the audit log for a change of a draft. It never holds an address or a subject. */
function auditDraft(call: CallContext, op: string, draft: DraftRecord, code: string): void {
	audit({
		op,
		actor: call.caller.id,
		actorKind: call.caller.kind,
		credential: call.caller.credential,
		target: draft.id,
		...(draft.mailboxId === call.caller.id ? {} : { mailbox: draft.mailboxId }),
		result: "ok",
		requestId: call.requestId,
		code,
	});
}

// --- The approval item in the notifications feed ------------------------------------------------

/**
 * Tells each person who can decide the draft: one item in the activity list of Chat. The item has ids only,
 * so no text of the mail leaves the mailbox. A failure does not fail the send: the person still finds the
 * draft with mail.list_pending_drafts.
 */
async function notifyApprovers(call: CallContext, draft: DraftRecord, approvers: readonly DraftApprover[]) {
	await Promise.all(
		approvers.map(async (approver) => {
			try {
				await principalStub(call.env, approver.principal_id).recordChatActivity([
					{
						id: approvalActivityId(draft.id),
						kind: "mail_approval",
						// The item is not about a room or a message. The field has the id of the draft, for the two answers.
						room_id: "",
						room_name: null,
						message_id: draft.id,
						parent_id: null,
						seq: 0,
						parent_seq: null,
						actor: draft.agent,
						emoji: null,
						preview:
							draft.heldBy === "policy"
								? "Asks for your approval to send mail to a recipient outside its outbound policy"
								: "Asks for your approval to send mail",
						draft: { draft_id: draft.id, mailbox_id: draft.mailboxId },
						created_at: draft.createdAt,
					},
				]);
			} catch (error) {
				log("warn", "mail: a person did not get the activity item of a pending draft", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}),
	);
}

// --- mail.send: the message waits ----------------------------------------------------------------

/** The result of `mail.send` for a message that waits. `approvers` is the people who can decide it now. */
export async function pendingApproval(
	call: CallContext,
	draft: DraftRecord,
	approvers?: readonly DraftApprover[],
): Promise<PendingApprovalResult> {
	// A draft after its time waits for nobody, also when the alarm of the mailbox is late.
	const waits = draft.status === "pending" && draft.expiresAt > Date.now();
	const agent = waits ? await getPrincipal(call.env.DIRECTORY, draft.agent.principal_id) : null;
	return {
		status: "pending_approval",
		draft_id: draft.id,
		mailbox_id: draft.mailboxId,
		held_by: draft.heldBy,
		blocked_recipients: draft.blocked,
		unapproved_recipients: draft.unapproved,
		approvers: [
			...(approvers ?? (agent ? await approversOf(call.env.DIRECTORY, agent, draft.mailboxId, draft.heldBy) : [])),
		],
		expires_at: iso(draft.expiresAt),
	};
}

/** The bytes of a base64 text, without a decode. */
function base64Bytes(text: string): number {
	const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
	return Math.max(0, Math.floor((text.length * 3) / 4) - padding);
}

/** The text of `policy_denied` for a message that the approval rule of a mailbox holds. */
export function approvalRuleDenial(addresses: readonly string[]): string {
	return `Your mail from this mailbox needs the approval of a person for mail to ${addresses.join(", ")}.`;
}

/**
 * Stores a message as a pending draft, because it must wait for the approval of a person: the outbound
 * policy of an agent refused a recipient (`blocked`), or the approval rule of the mailbox applies to the
 * sender (`unapproved`). Nothing is sent. `mail.send` already checked the message: the recipients exist, and
 * Asterra can compose it. Throws `policy_denied` when no person can decide the draft.
 */
export async function holdForApproval(
	call: CallContext,
	hold: {
		record: MailboxRecord;
		content: OutgoingContent;
		/** The alias that the message comes from, or null for the primary address of the mailbox. */
		fromAddress: string | null;
		bcc: string[];
		replyToMessageId: string | null;
		blocked: string[];
		heldBy: DraftHold;
		unapproved: string[];
		idempotencyKey: string | null;
		clientKey: string | null;
		requestHash: string;
		/** Throws when the agent lost its access to the mailbox while the handler worked. */
		recheck: () => Promise<void>;
	},
): Promise<PendingApprovalResult> {
	const db = call.env.DIRECTORY;
	const { principal } = call.caller;
	const { record, content } = hold;
	const approvers = await approversOf(db, principal, record.id, hold.heldBy);
	if (approvers.length === 0) {
		const denial =
			hold.heldBy === "policy"
				? outboundPolicyDenial(outboundMode(principal), hold.blocked)
				: approvalRuleDenial(hold.unapproved);
		throw new OperationError("policy_denied", `${denial} No person can approve this message.`);
	}
	if ((await countWaitingDraftsOfAgent(db, principal.id)) >= MAIL_LIMITS.pendingDraftsPerAgent) {
		throw new OperationError("rate_limited", TOO_MANY_DRAFTS_TEXT);
	}
	// A cancel gives a place back at once. This limit stops a loop of holds and cancels: each hold writes to
	// the directory and tells each approver.
	const lastHour = await countDraftsOfAgentSince(db, principal.id, Date.now() - 60 * 60 * 1000);
	if (lastHour >= MAIL_LIMITS.pendingDraftHoldsPerHour) {
		throw new OperationError(
			"rate_limited",
			`${lastHour} of your messages had to wait for an approval in the last hour. Wait, or ask a person to change your outbound policy or the approval rule of the mailbox.`,
		);
	}
	const draftId = newId("drf");
	const bodyKey = draftBodyKey(record.id, draftId);
	const body: DraftBody = {
		...(hold.fromAddress ? { from_address: hold.fromAddress } : {}),
		text: content.text,
		html: content.html ?? null,
		attachments: content.attachments,
	};
	await call.env.BLOBS.put(bodyKey, JSON.stringify(body), { httpMetadata: { contentType: "application/json" } });
	try {
		await hold.recheck();
	} catch (error) {
		// No draft references the object.
		await call.env.BLOBS.delete(bodyKey);
		throw error;
	}
	// After an error of this call, the draft can be in the mailbox. So the object stays, as the raw message of
	// a send does.
	const answer = await mailboxStub(call.env, record.id).holdDraft({
		id: draftId,
		mailboxId: record.id,
		agent: { principal_id: principal.id, kind: principal.kind, display_name: principal.display_name },
		bodyKey,
		to: content.to.map(normalizeCase),
		cc: content.cc.map(normalizeCase),
		bcc: hold.bcc.map(normalizeCase),
		subject: content.subject,
		snippet: snippetOf(content.text),
		attachments: content.attachments.map((attachment, index) => ({
			index,
			filename: attachment.filename,
			mime_type: attachment.mime_type,
			size: base64Bytes(attachment.content_base64),
		})),
		replyToMessageId: hold.replyToMessageId,
		blocked: hold.blocked,
		heldBy: hold.heldBy,
		unapproved: hold.unapproved,
		idempotencyKey: hold.idempotencyKey,
		clientKey: hold.clientKey,
		requestHash: hold.requestHash,
		expiresAt: Date.now() + (await pendingDraftLifeMs(db)),
	});
	if ("error" in answer || answer.duplicate) await call.env.BLOBS.delete(bodyKey);
	const held = accept(answer);
	if (!held.duplicate) {
		audit({
			op: "mail.send",
			actor: call.caller.id,
			actorKind: call.caller.kind,
			credential: call.caller.credential,
			target: held.draft.id,
			...(record.kind === "personal" ? {} : { mailbox: record.id }),
			result: "ok",
			requestId: call.requestId,
			code: `pending_approval:${hold.heldBy}`,
			// A person has no outbound policy.
			...(principal.kind === "agent"
				? { outboundMode: outboundMode(principal), externalRecipients: hold.blocked.length }
				: {}),
		});
		await notifyApprovers(call, held.draft, approvers);
	}
	return pendingApproval(call, held.draft, approvers);
}

// --- The operations of a pending draft -------------------------------------------------------------

/** A draft in the index, with what the caller can do with it. */
interface FoundDraft {
	index: DraftIndexRow;
	/** The sender that wrote the draft. Null when its account is gone. */
	agent: PrincipalRecord | null;
	/** True when the caller wrote the draft. */
	author: boolean;
	/** True when the caller can decide the draft. */
	decider: boolean;
}

/** Finds a draft that the caller can read: its author, or a person who can decide it. Else `not_found`. */
async function findDraft(call: CallContext, draftId: string): Promise<FoundDraft> {
	const db = call.env.DIRECTORY;
	const index = await draftIndexRow(db, draftId);
	if (!index) throw new OperationError("not_found", NO_DRAFT);
	const agent = await getPrincipal(db, index.agent_id);
	const author = call.caller.id === index.agent_id;
	const decider = agent !== null && (await canDecideDraft(db, call.caller, agent, index.mailbox_id, index.held_by));
	return { index, agent, author, decider };
}

/** The draft that the caller can decide, with its agent. Each other caller gets `forbidden`. */
async function draftToDecide(call: CallContext, draftId: string) {
	const found = await findDraft(call, draftId);
	if (!found.decider || !found.agent) {
		throw new OperationError(
			"forbidden",
			found.index.held_by === "mailbox"
				? "Only the people who decide for this mailbox can decide this pending draft, and never its sender."
				: found.agent?.service
					? "Only an owner or an admin can decide a pending draft of a service account."
					: "Only the sponsor of the agent can decide this pending draft. An owner or an admin can also decide a draft in a team mailbox.",
		);
	}
	const box = mailboxStub(call.env, found.index.mailbox_id);
	const draft = await box.getDraft(draftId);
	if (!draft) throw new OperationError("not_found", NO_DRAFT);
	return { agent: found.agent, box, draft };
}

function requireWaiting(draft: DraftRecord): void {
	if (draft.status !== "pending") {
		throw new OperationError("conflict", `This draft already has a decision: ${draft.status}.`);
	}
}

const NO_WAITING_DRAFT = "No draft that waits has that id. Read a sent message with mail.get_attachment.";

/**
 * The body of a draft that waited at the read of its record. Null when the body is gone: a decision, a cancel
 * or the expiry deletes it, and one of them can come between the two reads.
 */
async function readBody(env: Pick<Env, "BLOBS">, draft: DraftRecord): Promise<DraftBody | null> {
	const object = await env.BLOBS.get(draft.bodyKey);
	return object ? object.json<DraftBody>() : null;
}

/** The error for a draft that waits and has no body: the object is lost. */
function lostBody(draft: DraftRecord): Error {
	return new Error(`the body of the pending draft ${draft.id} is missing from R2`);
}

/**
 * Sanitizes the HTML of a draft, as for a message. The person who decides sees this HTML, and the recipient
 * gets the HTML of the agent. So the result also tells what the view does not show: the remote images, and
 * an HTML part that the sanitizer cannot read.
 */
async function safeDraftBody(draftId: string, body: DraftBody) {
	const plain = { text: body.text, html: null, remote_images_blocked: 0, html_unreadable: false };
	if (body.html === null) return plain;
	try {
		const safe = await sanitizeHtml(body.html);
		return { ...plain, html: safe.html, remote_images_blocked: safe.remoteImagesBlocked };
	} catch (error) {
		log("warn", "the HTML of a pending draft could not be sanitized; it is left out", {
			draftId,
			error: error instanceof Error ? error.message : String(error),
		});
		return { ...plain, html_unreadable: true };
	}
}

/**
 * The alias that a draft goes out from now: the alias that the agent picked, while it is still an alias of
 * the mailbox. Null for the primary address: the draft has no alias, or an admin removed it while the draft
 * waits.
 */
async function draftAlias(
	db: D1Database,
	mailbox: { id: string; address: string } | null,
	alias: string | undefined,
): Promise<string | null> {
	if (!alias || !mailbox) return null;
	try {
		const address = await fromAddressOf(db, mailbox, alias);
		return address === mailbox.address ? null : address;
	} catch (error) {
		if (error instanceof OperationError && error.code === "invalid") return null;
		throw error;
	}
}

/**
 * An approval does not run the outbound policy again, but the sender must still be able to send from the
 * mailbox: an active account, and for a shared mailbox the membership or the grant with mail.send. A person
 * who removed the sender from a mailbox stopped its mail from there.
 */
async function requireAgentCanSend(db: D1Database, agent: PrincipalRecord, mailboxId: string): Promise<void> {
	if (agent.archived_at !== null) {
		throw new OperationError(
			"conflict",
			"The sender is archived, so Asterra does not send its mail. Reject the draft.",
		);
	}
	if (mailboxId === agent.id) return;
	const scopes = isTeamMailboxId(mailboxId)
		? await teamMailboxMemberScopes(db, mailboxId, agent.id)
		: ((await delegatedMailboxFor(db, mailboxId, agent.id))?.scopes ?? null);
	if (!scopes?.includes("mail.send")) {
		throw new OperationError("conflict", "The sender can no longer send from this mailbox. Reject the draft.");
	}
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** True when the caller can change the outbound policy of the agent: the right, and the scope of the operation. */
function canAllow(call: CallContext, agent: PrincipalRecord): boolean {
	const needed = operations["directory.update_agent_policy"].scopes;
	return canManageAgent(call.caller, agent) && needed.every((scope) => call.caller.scopes.has(scope));
}

/** Throws `conflict` when the allowlist of the agent has no room for the addresses. */
function requireAllowlistRoom(agent: PrincipalRecord, blocked: readonly string[]): void {
	if (outboundMode(agent) !== "allowlist") return;
	const allowed = new Set(agent.outbound_allowlist);
	const added = blocked.filter((address) => !allowed.has(address) && !allowed.has(domainOf(address)));
	if (agent.outbound_allowlist.length + added.length > DIRECTORY_LIMITS.allowlistEntries) {
		throw new OperationError(
			"conflict",
			`The outbound allowlist of the agent has no room for ${added.length} more addresses. Use the action approve, or change the policy first.`,
		);
	}
}

/**
 * What `approve_and_allow` adds to the allowlist of the agent, checked before the decision: the caller needs
 * the right and the scope of directory.update_agent_policy, and the list needs room.
 */
function requireCanAllow(call: CallContext, agent: PrincipalRecord, blocked: readonly string[]): void {
	if (!canAllow(call, agent)) {
		throw new OperationError(
			"forbidden",
			`This action changes the outbound policy of the agent. The credential needs the scope ${operations["directory.update_agent_policy"].scopes.join(", ")}.`,
		);
	}
	requireAllowlistRoom(agent, blocked);
}

/** What `approve_always` changes after the send. */
interface AlwaysPlan {
	/** The addresses for the approved recipients of the sender in the mailbox. */
	approved: string[];
	/** The blocked addresses for the outbound allowlist of the agent. */
	allow: string[];
}

/** The scopes of the operation that changes the approved recipients of a sender in this mailbox. */
function ruleScopes(mailboxId: string, senderId: string): readonly Scope[] {
	if (mailboxId === senderId) return operations["directory.update_agent_mail_approval"].scopes;
	if (isTeamMailboxId(mailboxId)) return operations["directory.add_team_mailbox_member"].scopes;
	return operations["mail.set_delegate"].scopes;
}

/**
 * What `approve_always` remembers, checked before the decision.
 *
 * The approved recipients of the sender in the mailbox get the chosen recipients that the approval rule did
 * not allow. This applies only to a draft that the rule holds, while the sender still has the rule: the
 * person then decides for the mailbox. A person who decides for the outbound policy only (`held_by: policy`)
 * never changes the rule of a mailbox. The credential needs the scope of the operation that changes that list.
 *
 * The allowlist of the agent gets the chosen addresses that the outbound policy refused, when the caller can
 * change that policy. A person of a mailbox who cannot change the policy changes only the approved recipients:
 * the policy can then still hold the next message.
 */
async function planAlways(
	call: CallContext,
	sender: PrincipalRecord,
	draft: DraftRecord,
	chosenInput: readonly string[] | undefined,
): Promise<AlwaysPlan> {
	const all = [...new Set([...draft.to, ...draft.cc, ...draft.bcc].map((address) => address.toLowerCase()))];
	const chosen = chosenInput ? [...new Set(chosenInput.map((address) => address.toLowerCase()))] : all;
	const unknown = chosen.filter((address) => !all.includes(address));
	if (unknown.length > 0) {
		throw new OperationError(
			"invalid",
			`always_recipients names an address that is not a recipient of the draft: ${unknown.join(", ")}.`,
		);
	}
	const rule = draft.heldBy === "mailbox" ? await senderApproval(call.env.DIRECTORY, draft.mailboxId, sender.id) : null;
	const approved =
		rule?.requires_approval === true
			? chosen.filter((address) => draft.unapproved.includes(address) && !rule.approved_recipients.includes(address))
			: [];
	if (approved.length > 0) {
		const needed = ruleScopes(draft.mailboxId, sender.id);
		if (!needed.every((scope) => call.caller.scopes.has(scope))) {
			throw new OperationError(
				"forbidden",
				`This action changes the approved recipients of the sender in this mailbox. The credential needs the scope ${needed.join(", ")}. Use the action approve to send the message only.`,
			);
		}
		if ((rule?.approved_recipients.length ?? 0) + approved.length > MAIL_APPROVAL_LIMITS.approvedRecipients) {
			throw new OperationError(
				"conflict",
				`The approved recipients of the sender in this mailbox have no room for ${approved.length} more addresses. Use the action approve, or remove addresses from the list first.`,
			);
		}
	}
	const blocked = draft.blocked.filter((address) => chosen.includes(address));
	if (blocked.length === 0) return { approved, allow: [] };
	if (canAllow(call, sender)) {
		requireAllowlistRoom(sender, blocked);
		return { approved, allow: blocked };
	}
	// With nothing for the approved recipients, the action would change nothing: the caller gets the refusal
	// of approve_and_allow.
	if (approved.length === 0) requireCanAllow(call, sender, blocked);
	return { approved, allow: [] };
}

/** Adds the chosen recipients to the approved recipients of the sender, after the approval. Returns what it added. */
async function rememberApproved(
	call: CallContext,
	sender: PrincipalRecord,
	draft: DraftRecord,
	addresses: readonly string[],
): Promise<string[]> {
	if (addresses.length === 0) return [];
	// The message is in the outbox, so the call does not fail. The result tells that nothing was added.
	let added: Awaited<ReturnType<typeof addApprovedRecipients>>;
	try {
		added = await addApprovedRecipients(call.env.DIRECTORY, draft.mailboxId, sender.id, addresses);
	} catch (error) {
		log("warn", "mail: approve_always did not change the approved recipients", {
			reason: error instanceof Error ? error.message : String(error),
		});
		return [];
	}
	if (added === null || added === "full") {
		log("warn", "mail: approve_always did not change the approved recipients", { reason: added ?? "no rule" });
		return [];
	}
	// The line has the number of the addresses, and never an address.
	if (added.length > 0) auditDraft(call, "mail.approve_draft", draft, `approved_recipients:${added.length}`);
	return added;
}

/** Adds the blocked addresses to the allowlist of the agent, after the approval. Returns what it added. */
async function allowBlocked(
	call: CallContext,
	agent: PrincipalRecord,
	draft: DraftRecord,
	addresses: readonly string[],
): Promise<string[]> {
	if (addresses.length === 0) return [];
	// The message is in the outbox, so the call does not fail. The result tells that nothing was added.
	let result: Awaited<ReturnType<typeof allowOutboundAddresses>>;
	try {
		result = await allowOutboundAddresses(
			call.env.DIRECTORY,
			agent.id,
			[...addresses],
			DIRECTORY_LIMITS.allowlistEntries,
		);
	} catch (error) {
		// The policy changed during each attempt, or the directory failed. The decision is final, so an error
		// here would tell the person that nothing happened.
		log("warn", "mail: the approval did not change the outbound allowlist", {
			reason: error instanceof Error ? error.message : String(error),
		});
		return [];
	}
	if (result === null || result === "full") {
		log("warn", "mail: the approval did not change the outbound allowlist", { reason: result ?? "no agent" });
		return [];
	}
	if (result.added.length > 0) {
		// The same line as directory.update_agent_policy, so one search finds each change of a policy.
		audit({
			op: "directory.update_agent_policy",
			actor: call.caller.id,
			actorKind: call.caller.kind,
			credential: call.caller.credential,
			target: agent.id,
			result: "ok",
			requestId: call.requestId,
			outboundMode: result.mode,
			previousOutboundMode: result.previousMode,
			code: `mail.approve_draft:${draft.id}`,
		});
	}
	return result.added;
}

export const draftHandlers: Pick<HandlerMap<CallContext>, DraftOperation> = {
	async "mail.list_pending_drafts"(call, input) {
		const db = call.env.DIRECTORY;
		const person = call.caller.principal.kind === "human";
		const role = input.role ?? (person ? "approver" : "author");
		// An agent never decides a draft, so it is the approver of none.
		const rows =
			role === "author"
				? await waitingDraftsOfAgent(db, call.caller.id)
				: person
					? await waitingDraftsFor(db, { id: call.caller.id, admin: isAdmin(call.caller) })
					: [];
		// The index can be a short time behind the mailboxes. The mailbox of each draft has its state.
		const byMailbox = new Map<string, string[]>();
		for (const row of rows) byMailbox.set(row.mailbox_id, [...(byMailbox.get(row.mailbox_id) ?? []), row.id]);
		const lists = await Promise.all(
			[...byMailbox].map(([mailboxId, ids]) => mailboxStub(call.env, mailboxId).getDrafts(ids)),
		);
		const drafts = lists
			.flat()
			.filter((draft) => draft.status === "pending")
			.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
		return { drafts: drafts.map(toPendingDraft) };
	},

	async "mail.get_pending_draft"(call, input) {
		const found = await findDraft(call, input.draft_id);
		if (!found.author && !found.decider) throw new OperationError("not_found", NO_DRAFT);
		const box = mailboxStub(call.env, found.index.mailbox_id);
		let detail = await box.getDraftDetail(input.draft_id);
		if (!detail) throw new OperationError("not_found", NO_DRAFT);
		let body = detail.draft.status === "pending" ? await readBody(call.env, detail.draft) : null;
		if (detail.draft.status === "pending" && body === null) {
			// The draft got its decision after the first read. The second read has that state.
			detail = await box.getDraftDetail(input.draft_id);
			if (!detail) throw new OperationError("not_found", NO_DRAFT);
			if (detail.draft.status === "pending") throw lostBody(detail.draft);
			body = null;
		}
		const { draft } = detail;
		const waits = draft.status === "pending";
		// The address that the message goes out from if a person approves it now, as mail.approve_draft decides it.
		const db = call.env.DIRECTORY;
		const alias = body?.from_address
			? await draftAlias(db, await getMailbox(db, draft.mailboxId), body.from_address)
			: null;
		return {
			...toPendingDraft(draft),
			body: body ? { ...(await safeDraftBody(draft.id, body)), from_address: alias } : null,
			approvers:
				waits && found.agent ? await approversOf(call.env.DIRECTORY, found.agent, draft.mailboxId, draft.heldBy) : [],
			can_decide: waits && found.decider,
			history: detail.history.map((event) => toLogEntry(draft, event)),
		};
	},

	async "mail.get_pending_draft_attachment"(call, input) {
		const found = await findDraft(call, input.draft_id);
		if (!found.author && !found.decider) throw new OperationError("not_found", NO_DRAFT);
		const draft = await mailboxStub(call.env, found.index.mailbox_id).getDraft(input.draft_id);
		if (draft?.status !== "pending") throw new OperationError("not_found", NO_WAITING_DRAFT);
		const meta = draft.attachments[input.index];
		if (!meta) throw new OperationError("not_found", "The draft has no attachment with that index.");
		if (meta.size > MAIL_LIMITS.attachmentDownloadBytes) {
			throw new OperationError("payload_too_large", "The attachment is too large to return.");
		}
		const body = await readBody(call.env, draft);
		// The draft got its decision after the read of its record.
		if (!body) throw new OperationError("not_found", NO_WAITING_DRAFT);
		const attachment = body.attachments[input.index];
		if (!attachment) throw new OperationError("not_found", "The draft has no attachment with that index.");
		// The stored text is what the agent gave. A decode and an encode give one standard form of it.
		const content = base64ToBytes(attachment.content_base64);
		return {
			filename: attachment.filename,
			mime_type: attachment.mime_type,
			size: content.byteLength,
			untrusted: true as const,
			content_base64: bytesToBase64(content),
		};
	},

	async "mail.cancel_pending_draft"(call, input) {
		const found = await findDraft(call, input.draft_id);
		// Only the sender that wrote the draft cancels it. A different caller gets the answer for no draft.
		if (!found.author) throw new OperationError("not_found", NO_DRAFT);
		const box = mailboxStub(call.env, found.index.mailbox_id);
		const draft = accept(await box.cancelDraft(input.draft_id, call.caller.id));
		auditDraft(call, "mail.cancel_pending_draft", draft, "canceled");
		await forgetApproval(call.env, found.agent, draft);
		return { draft: toPendingDraft(draft) };
	},

	async "mail.approve_draft"(call, input) {
		const { agent, box, draft } = await draftToDecide(call, input.draft_id);
		requireWaiting(draft);
		const db = call.env.DIRECTORY;
		await requireAgentCanSend(db, agent, draft.mailboxId);
		const mailbox = await getMailbox(db, draft.mailboxId);
		if (!mailbox) throw new OperationError("conflict", "The mailbox of this draft is gone. Reject the draft.");
		if (input.action === "approve_and_allow") requireCanAllow(call, agent, draft.blocked);
		const always =
			input.action === "approve_always" ? await planAlways(call, agent, draft, input.always_recipients) : null;

		const body = await readBody(call.env, draft);
		if (!body) {
			// A different decision came after the read of the draft, and deleted the body.
			const now = await box.getDraft(draft.id);
			if (now) requireWaiting(now);
			throw lostBody(draft);
		}
		const { edits } = input;
		const to = edits?.to ?? draft.to;
		const cc = edits?.cc ?? draft.cc;
		const bcc = edits?.bcc ?? draft.bcc;
		const count = to.length + cc.length + bcc.length;
		if (count === 0) throw new OperationError("invalid", "Name at least one recipient.");
		if (count > MAIL_LIMITS.recipients) {
			throw new OperationError(
				"invalid",
				`Name at most ${MAIL_LIMITS.recipients} recipients in to, cc and bcc together.`,
			);
		}
		const subject = edits?.subject ?? draft.subject;
		const text = edits?.text ?? body.text;
		// A change of the text without a new HTML part removes the HTML part, so the two parts never differ.
		const html = edits?.html !== undefined ? edits.html : edits?.text !== undefined ? null : body.html;
		const final = { to: to.map(normalizeCase), cc: cc.map(normalizeCase), bcc: bcc.map(normalizeCase), subject };
		const edited =
			!sameList(final.to, draft.to) ||
			!sameList(final.cc, draft.cc) ||
			!sameList(final.bcc, draft.bcc) ||
			subject !== draft.subject ||
			text !== body.text ||
			html !== body.html;

		// The decision of the person replaces the outbound policy of the agent for this message, also for a
		// recipient that the person added. Each other check of a send applies.
		const recipients = await resolveRecipients(call.env, mailbox.id, [...to, ...cc, ...bcc]);
		// A message that the draft answered can be gone. The message then goes out with the subject of the draft.
		const reply = draft.replyToMessageId ? await box.getReplyContext(draft.replyToMessageId) : null;
		const content: OutgoingContent = {
			to,
			cc,
			subject,
			text,
			html: html ?? undefined,
			attachments: body.attachments,
		};
		// The message comes from the alias that the agent picked. An admin can remove the alias while the draft
		// waits: the message then comes from the primary address of the mailbox.
		const fromAddress = (await draftAlias(db, mailbox, body.from_address)) ?? mailbox.address;
		const composed = composeOutgoing(
			{ address: fromAddress, display_name: mailbox.display_name },
			content,
			recipients,
			reply,
			draft.agent.kind === "agent",
		);
		const stored = await storeOutgoing(call.env, mailbox.id, composed.bytes);
		// The steps above are slow. An admin can archive the agent or remove it from the team mailbox in that
		// time, and the owner of a mailbox can remove its grant. So the handler reads the agent again and checks
		// its access again, just before the mailbox stores the message, as `mail.send` does. This check and the
		// store are not one transaction: a change between them is too late to stop this send.
		try {
			const now = await getPrincipal(db, agent.id);
			if (!now) throw new OperationError("conflict", "The agent is gone, so Asterra does not send its mail.");
			await requireAgentCanSend(db, now, draft.mailboxId);
			// The person can lose the right to decide in that time too: a new sponsor, a removal from the team
			// mailbox, or the approval rule for the person. The role of the person is that of the credential check.
			if (!(await canDecideDraft(db, call.caller, now, draft.mailboxId, draft.heldBy))) {
				throw new OperationError("forbidden", "You can no longer decide this pending draft.");
			}
		} catch (error) {
			// No message references the object of this attempt.
			await call.env.BLOBS.delete(stored.rawKey);
			throw error;
		}
		const by: DraftApprover = { principal_id: call.caller.id, display_name: call.caller.principal.display_name };
		const answer = await box.approveDraft({
			draftId: draft.id,
			send: {
				messageId: composed.messageId,
				// The key of the agent stays with the draft: the approval is not a second send of the agent.
				idempotencyKey: null,
				requestHash: "",
				contentHash: stored.contentHash,
				rawKey: stored.rawKey,
				size: composed.bytes.byteLength,
				internalDate: composed.date.getTime(),
				parsed: stored.parsed,
				bcc: final.bcc.map((address) => ({ name: null, address })),
				replyThreadId: reply?.threadId ?? null,
				recipients,
				// The sender of the draft wrote the message and stays its sender. The approval is a second record.
				sentBy: draft.agent,
				mayScreen: false,
			},
			by,
			action: input.action,
			edited,
			final,
		});
		if ("error" in answer) {
			// A different decision won. No message references the object of this attempt.
			await call.env.BLOBS.delete(stored.rawKey);
		}
		const approved = accept(answer);
		auditDraft(call, "mail.approve_draft", approved.draft, edited ? `${input.action}:edited` : input.action);
		const allowlistAdded = await allowBlocked(
			call,
			agent,
			approved.draft,
			input.action === "approve_and_allow" ? draft.blocked : (always?.allow ?? []),
		);
		const approvedAdded = await rememberApproved(call, agent, approved.draft, always?.approved ?? []);
		await forgetApproval(call.env, agent, approved.draft);
		return {
			draft: toPendingDraft(approved.draft),
			message_id: approved.result.message_id,
			thread_id: approved.result.thread_id,
			recipients: approved.result.recipients,
			allowlist_added: allowlistAdded,
			approved_recipients_added: approvedAdded,
		};
	},

	async "mail.reject_draft"(call, input) {
		const { agent, box } = await draftToDecide(call, input.draft_id);
		const by: DraftApprover = { principal_id: call.caller.id, display_name: call.caller.principal.display_name };
		const draft = accept(await box.rejectDraft(input.draft_id, by, input.reason ?? null));
		auditDraft(call, "mail.reject_draft", draft, "rejected");
		await forgetApproval(call.env, agent, draft);
		return { draft: toPendingDraft(draft) };
	},

	async "mail.list_draft_log"(call, input) {
		if (call.caller.kind !== "human" || !isAdmin(call.caller)) {
			throw new OperationError("forbidden", "Only owners and admins can read the log of the pending drafts.");
		}
		const limit = input.limit ?? MAIL_LIMITS.pageSize;
		const cursor =
			input.cursor === undefined ? null : decodeCursor<[number, string]>(input.cursor, ["number", "string"]);
		if (input.cursor !== undefined && cursor === null) throw new OperationError("invalid", "The cursor is not valid.");
		const rows = await listDraftLog(
			call.env.DIRECTORY,
			{ draftId: input.draft_id, agentId: input.agent_id, mailboxId: input.mailbox_id },
			cursor === null ? null : { at: cursor[0], id: cursor[1] },
			limit + 1,
		);
		const shown = rows.slice(0, limit);
		const last = shown[shown.length - 1];
		return {
			entries: shown.map((row) => ({
				id: row.id,
				draft_id: row.draft_id,
				mailbox_id: row.mailbox_id,
				agent_id: row.agent_id,
				action: row.action,
				actor: { principal_id: row.actor_id, kind: row.actor_kind, display_name: row.actor_name },
				at: iso(row.at),
				recipients: recipientsOfLog(row),
				reason: row.reason,
			})),
			next_cursor: rows.length > limit && last ? encodeCursor([last.at, last.id]) : null,
		};
	},
};

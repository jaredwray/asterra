import { MAIL_LIMITS } from "@asterra/contracts";
import { domainOf, mailDomains, resolveMailboxAddress } from "../identity/index.ts";
import { base64ToBytes, newId, OperationError } from "../platform/index.ts";
import { storeRaw } from "./delivery.ts";
import { composeMessage } from "./mime/compose.ts";
import { parseMail } from "./mime/parse.ts";
import { replySubject } from "./threading.ts";

// What `mail.send` and the approval of a pending draft share: the recipients of a message, and the
// message that goes out. The two paths make the same message from the same input.

export interface Recipient {
	address: string;
	kind: "local" | "external";
	/** The mailbox of a local recipient: the id of a principal or of a team mailbox. */
	mailboxId: string | null;
	/** True when the recipient is the mailbox that sends the message. */
	self: boolean;
}

/** Domains are case-insensitive. Local parts keep their case, as RFC 5321 asks. */
export function normalizeCase(address: string): string {
	const at = address.lastIndexOf("@");
	return `${address.slice(0, at)}@${address.slice(at + 1).toLowerCase()}`;
}

/**
 * Sorts the recipients into mailboxes of this deployment and external addresses. Each address
 * gets one delivery, and each local mailbox gets one copy, also when two of its addresses appear.
 * `senderId` is the mailbox that sends the message.
 */
export async function resolveRecipients(
	env: Pick<Env, "DIRECTORY">,
	senderId: string,
	addresses: string[],
): Promise<Recipient[]> {
	const domains = await mailDomains(env.DIRECTORY);
	const byAddress = new Map<string, Recipient>();
	const localMailboxes = new Set<string>();
	for (const raw of addresses) {
		// The lowercase form is the key for duplicates and policy. An external envelope keeps the case
		// of its local part, which RFC 5321 lets the receiving server treat as significant.
		const key = raw.trim().toLowerCase();
		if (byAddress.has(key)) continue;
		if (!domains.has(domainOf(key))) {
			byAddress.set(key, { address: normalizeCase(raw.trim()), kind: "external", mailboxId: null, self: false });
			continue;
		}
		const address = key;
		const recipient = await resolveMailboxAddress(env.DIRECTORY, address);
		if (!recipient) throw new OperationError("not_found", `No mailbox has the address ${address}.`);
		if (localMailboxes.has(recipient.id)) continue;
		localMailboxes.add(recipient.id);
		byAddress.set(key, { address, kind: "local", mailboxId: recipient.id, self: recipient.id === senderId });
	}
	return [...byAddress.values()];
}

/** What a reply needs from the message that it answers. */
export interface ReplyContext {
	threadId: string;
	messageIdHeader: string | null;
	references: string[];
	subject: string;
}

/** The subject of a message: the subject of the caller, or the subject of the message that it answers. */
export function subjectOf(subject: string | undefined, reply: ReplyContext | null): string {
	return subject ?? (reply ? replySubject(reply.subject) : "");
}

/** The content of a message that goes out, as `mail.send` takes it. */
export interface OutgoingContent {
	to: string[];
	cc: string[];
	subject: string;
	text: string;
	html: string | undefined;
	attachments: { filename: string; mime_type: string; content_base64: string }[];
}

/**
 * Makes the raw message. Throws `invalid` for content that is not valid, and `payload_too_large` for a
 * message over the limit. The limit is lower when a recipient is outside this deployment. An agent wrote
 * the message when `byAgent` is true: the message then has the agent headers. It never has a header about
 * an approval.
 */
export function composeOutgoing(
	mailbox: { address: string; display_name: string },
	content: OutgoingContent,
	recipients: readonly Recipient[],
	reply: ReplyContext | null,
	byAgent: boolean,
): { messageId: string; bytes: Uint8Array; date: Date } {
	const limit = recipients.some((r) => r.kind === "external")
		? MAIL_LIMITS.externalMessageBytes
		: MAIL_LIMITS.messageBytes;
	const tooLarge = (bytes: number) =>
		new OperationError(
			"payload_too_large",
			`The message is ${bytes} bytes. The limit is ${limit} bytes${limit === MAIL_LIMITS.externalMessageBytes ? " when a recipient is outside this deployment (Email Service)" : ""}.`,
		);
	// Refuse before anything is decoded, so an oversized request costs no memory.
	const attachmentBytes = content.attachments.reduce(
		(sum, a) => sum + Math.floor((a.content_base64.length * 3) / 4),
		0,
	);
	if (attachmentBytes > limit) throw tooLarge(attachmentBytes);
	const attachments = content.attachments.map((attachment) => {
		try {
			return {
				filename: attachment.filename,
				mimeType: attachment.mime_type,
				content: base64ToBytes(attachment.content_base64),
			};
		} catch {
			throw new OperationError("invalid", `The content of ${attachment.filename} is not valid base64.`);
		}
	});
	const messageId = newId("msg");
	const date = new Date();
	let raw: string;
	try {
		raw = composeMessage({
			from: { name: mailbox.display_name, address: mailbox.address },
			to: content.to.map(normalizeCase),
			cc: content.cc.map(normalizeCase),
			subject: content.subject,
			text: content.text,
			html: content.html,
			messageId: `<${messageId.toLowerCase()}@${domainOf(mailbox.address)}>`,
			inReplyTo: reply?.messageIdHeader ?? null,
			references: reply
				? [...reply.references.slice(-19), ...(reply.messageIdHeader ? [reply.messageIdHeader] : [])]
				: undefined,
			date,
			attachments,
			headers: byAgent
				? [
						["X-Asterra-Agent", "true"],
						["X-Soldock-Agent", "true"],
					]
				: undefined,
		});
	} catch (error) {
		throw new OperationError("invalid", error instanceof Error ? error.message : "The message is not valid.");
	}
	const bytes = new TextEncoder().encode(raw);
	if (bytes.byteLength > limit) throw tooLarge(bytes.byteLength);
	return { messageId, bytes, date };
}

/** Writes the raw message to R2 and parses it, as the mailbox stores it. */
export async function storeOutgoing(env: Pick<Env, "BLOBS">, mailboxId: string, bytes: Uint8Array) {
	const { contentHash, rawKey } = await storeRaw(env, mailboxId, bytes);
	return { contentHash, rawKey, parsed: await parseMail(bytes, { authservId: "" }) };
}

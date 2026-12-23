import { EmailAddress, MAIL_APPROVAL_LIMITS, type Principal } from "@asterra/contracts";
import { type AccessMember, accessMembers } from "../admin/mailboxScopes.ts";

// The approval rule of a mailbox, as the settings of the mailbox show it. The rule is for one sender in one
// mailbox: the mail of that sender waits in Mail › Approvals for a person. The server applies the rule and
// decides who can change it. This module has the rows and the words of the settings.

/** What a mailbox stores about one sender: the scopes of the membership or the grant, and the rule. */
export interface StoredSender {
	principal_id: string;
	scopes: readonly string[];
	requires_approval: boolean;
	approved_recipients: readonly string[];
}

/** A change of the rule of one sender. A field that is not set stays as it is. */
export interface SenderRule {
	requires_approval?: boolean;
	approved_recipients?: string[];
}

/** One sender of a mailbox, as a row of the Approvals section. */
export interface SenderRow extends AccessMember {
	requiresApproval: boolean;
	approvedRecipients: readonly string[];
}

/**
 * The rows of the Approvals section: each principal that can send from the mailbox, in the stored order. A
 * principal that can only read or change the mailbox sends no mail, so it has no row. `everyone` has the scopes
 * of each person of the organization in a shared mailbox: a person who is a member can also send with them.
 */
export function senderRows(
	stored: readonly StoredSender[],
	principals: readonly Principal[],
	everyone: readonly string[] = [],
): SenderRow[] {
	const rules = new Map(stored.map((sender) => [sender.principal_id, sender]));
	return accessMembers(stored, principals)
		.filter(
			(member) => member.scopes.includes("mail.send") || (member.kind === "human" && everyone.includes("mail.send")),
		)
		.map((member) => ({
			...member,
			requiresApproval: rules.get(member.id)?.requires_approval ?? false,
			approvedRecipients: rules.get(member.id)?.approved_recipients ?? [],
		}));
}

/**
 * The list of the approved recipients after the person adds the address in `text`. `error` tells why the
 * address cannot go into the list. The list has each address one time, in lowercase, as the server stores it.
 */
export function addApprovedRecipient(
	list: readonly string[],
	text: string,
): { list: string[]; error: null } | { list: null; error: string } {
	const parsed = EmailAddress.safeParse(text.trim());
	if (!parsed.success) return { list: null, error: "Enter one email address." };
	const address = parsed.data.toLowerCase();
	if (list.includes(address)) return { list: null, error: `${address} is in the list already.` };
	if (list.length >= MAIL_APPROVAL_LIMITS.approvedRecipients) {
		return {
			list: null,
			error: `The list can have at most ${MAIL_APPROVAL_LIMITS.approvedRecipients} addresses. Remove one first.`,
		};
	}
	return { list: [...list, address], error: null };
}

/** The people who can go into the copy list of an agent: each active person who is not in it. */
export function copyCandidates(principals: readonly Principal[], autoCc: readonly string[]): Principal[] {
	return principals
		.filter(
			(principal) => principal.kind === "human" && principal.archived_at === null && !autoCc.includes(principal.id),
		)
		.sort((a, b) => a.display_name.localeCompare(b.display_name));
}

/** True when the copy list has the most people that it can have. */
export function copyListFull(autoCc: readonly string[]): boolean {
	return autoCc.length >= MAIL_APPROVAL_LIMITS.autoCc;
}

/** Who decides the mail of a sender that the rule of a mailbox holds, in words, for the kind of the mailbox. */
export function approversText(mailbox: { kind: "personal" | "team" | "delegated" | "agent"; owner?: string }): string {
	switch (mailbox.kind) {
		case "personal":
			return "you";
		case "delegated":
			return mailbox.owner ?? "the owner of the mailbox";
		case "team":
			return "a member who sends without an approval, an owner or an admin";
		case "agent":
			return "its sponsor, an owner or an admin";
	}
}

/**
 * The rule of the person in a mailbox that a different person or a team owns, in words. `approvers` names who
 * decides the mail (`approversText`).
 */
export function ownRuleText(
	rule: { requires_approval: boolean; approved_recipients: readonly string[] },
	approvers: string,
): string {
	if (!rule.requires_approval) return "The mail that you send from this mailbox needs no approval.";
	const held = `The mail that you send from this mailbox waits for the approval of ${approvers}.`;
	if (rule.approved_recipients.length === 0) return held;
	return `${held} Mail goes out at once when each of its recipients is in your approved recipients: ${rule.approved_recipients.join(", ")}.`;
}

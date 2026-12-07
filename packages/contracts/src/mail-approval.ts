import { EmailAddress } from "./common.ts";
import { z } from "./zod.ts";

// The approval rule of a mailbox: a sender whose mail waits for the approval of a person before it goes out.
// The rule is for one sender in one mailbox: an agent or a service account in its own mailbox, a delegate in
// the mailbox of a person, or a member of a team mailbox. `mail.send` holds the message as a pending draft.

export const MAIL_APPROVAL_LIMITS = {
	/** The addresses that one sender can mail from one mailbox with no approval. */
	approvedRecipients: 200,
	/** The people who get a copy of the mail that an agent or a service account sends with no approval. */
	autoCc: 10,
} as const;

/** One address that a sender can mail with no approval, in lowercase. */
const ApprovedRecipient = EmailAddress.transform((address) => address.toLowerCase());

/** The addresses that a sender can mail from a mailbox with no approval: each one time, in lowercase. */
export const ApprovedRecipients = z
	.array(ApprovedRecipient)
	.max(MAIL_APPROVAL_LIMITS.approvedRecipients)
	.refine((list) => new Set(list).size === list.length, "must not name an address two times");

/** What a mailbox rule says about one sender. */
export const SenderApproval = {
	/** True when the mail of the sender from this mailbox waits for the approval of a person. */
	requires_approval: z.boolean(),
	/**
	 * The addresses that the sender can mail from this mailbox with no approval, in lowercase. A person adds
	 * them with the action approve_always of mail.approve_draft. A message goes out with no approval only when
	 * each of its recipients is in the list.
	 */
	approved_recipients: z.array(z.string()),
};

/** Why a message waits as a pending draft. */
export const DRAFT_HOLDS = ["policy", "mailbox"] as const;
/**
 * `policy`: the outbound policy of the agent refused a recipient. `mailbox`: the approval rule of the mailbox
 * applies to the sender, and the policy refused no recipient.
 */
export const DraftHold = z.enum(DRAFT_HOLDS);
export type DraftHold = z.infer<typeof DraftHold>;

/** The text about the approval rule for the descriptions of the operations. */
export const APPROVAL_RULE_TEXT =
	"The approval rule of a mailbox is for one sender: the mail of that sender from the mailbox waits as a pending draft until a person approves it (see mail.send). The sender still sends with no approval to the addresses in approved_recipients, when each recipient of the message is in that list.";

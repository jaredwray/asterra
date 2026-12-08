import {
	ApiError,
	type DraftLogEntry,
	EmailAddress,
	type InputOf,
	type Message,
	type PendingDraft,
	type PendingDraftDetail,
} from "@asterra/contracts";
import { useEffect, useState } from "react";
import { api } from "../../lib/api.ts";
import { plural } from "../../lib/format.ts";
import { useLatestLoad } from "../../lib/latestLoad.ts";

// A pending draft is mail that waits for the approval of a person: the outbound policy of an agent refused a
// recipient, or the approval rule of the mailbox applies to its sender. The sender is an agent, a service
// account or a person. This module has the words and the edits of the approval views. The server decides who
// can approve.

const POLL_MS = 60_000;
const DAY_MS = 86_400_000;

/**
 * The drafts that the person can decide now (`mail.list_pending_drafts`), for the count in the sidebar and
 * for the list, and the drafts that the person wrote and that wait (`role: author`). Null until the first
 * load. They load again when `refreshKey` grows, each minute, and when the window gets the focus. A failed
 * load keeps the last lists.
 */
export function usePendingDrafts(refreshKey: number): {
	drafts: PendingDraft[] | null;
	own: PendingDraft[] | null;
	reload: () => Promise<void>;
} {
	const [drafts, setDrafts] = useState<PendingDraft[] | null>(null);
	const [own, setOwn] = useState<PendingDraft[] | null>(null);

	// One load runs at a time: each change in Mail asks for a load, and a burst of changes needs only the last
	// one (`lib/latestLoad.ts`).
	const reload = useLatestLoad(async () => {
		try {
			const [toDecide, written] = await Promise.all([
				api.call("mail.list_pending_drafts"),
				api.call("mail.list_pending_drafts", { role: "author" }),
			]);
			setDrafts(toDecide.drafts);
			setOwn(written.drafts);
		} catch {
			// The next load tries again. A 401 shows the sign-in page through lib/api.ts.
		}
	});

	useEffect(() => {
		void refreshKey;
		void reload();
		const loadIfVisible = () => {
			if (document.visibilityState === "visible") void reload();
		};
		const timer = window.setInterval(loadIfVisible, POLL_MS);
		window.addEventListener("focus", loadIfVisible);
		return () => {
			window.clearInterval(timer);
			window.removeEventListener("focus", loadIfVisible);
		};
	}, [reload, refreshKey]);

	return { drafts, own, reload };
}

/**
 * True when the sidebar shows the Approvals item: a draft waits for the decision of the person, a draft of
 * the person waits, or the view is open.
 */
export function showApprovals(pending: number, active: boolean, own = 0): boolean {
	return pending > 0 || own > 0 || active;
}

/**
 * True when the draft has a decision after a failed answer: a different person decided it, its sender canceled
 * it, or it expired (`conflict`), or the person cannot read it now (`not_found`). The row then goes away.
 */
export function draftIsGone(error: unknown): boolean {
	return error instanceof ApiError && (error.code === "not_found" || error.code === "conflict");
}

/** The subject of a draft, or the words for no subject. */
export function draftSubject(draft: Pick<PendingDraft, "subject">): string {
	return draft.subject.trim() || "(no subject)";
}

/** The recipients of a draft in one line: "To a@x.example, b@y.example. Cc c@z.example." */
export function recipientsLine(draft: Pick<PendingDraft, "to" | "cc" | "bcc">): string {
	const part = (name: string, addresses: readonly string[]) =>
		addresses.length > 0 ? `${name} ${addresses.join(", ")}.` : null;
	return [part("To", draft.to), part("Cc", draft.cc), part("Bcc", draft.bcc)].filter(Boolean).join(" ");
}

/**
 * The recipients that Approve always can remember, each one time, in lowercase, as `always_recipients` of
 * `mail.approve_draft` names them. They are the recipients that the approval rule or the outbound policy did
 * not allow. A recipient that the sender can mail already, and the address of the mailbox, are not a choice.
 */
export function alwaysChoices(
	draft: Pick<PendingDraft, "to" | "cc" | "bcc" | "unapproved_recipients" | "blocked_recipients">,
): string[] {
	const held = new Set(
		[...draft.unapproved_recipients, ...draft.blocked_recipients].map((address) => address.toLowerCase()),
	);
	const all = [...draft.to, ...draft.cc, ...draft.bcc].map((address) => address.toLowerCase());
	return [...new Set(all)].filter((address) => held.has(address));
}

type HoldFacts = Pick<PendingDraft, "held_by" | "blocked_recipients" | "unapproved_recipients" | "agent">;

/**
 * Why a draft waits, in one or two sentences. The approval rule of the mailbox holds the mail of its sender.
 * The outbound policy of an agent refuses a recipient. The two can apply to one message.
 */
export function holdText(draft: HoldFacts): string {
	const policy =
		draft.blocked_recipients.length > 0
			? `The outbound policy of ${draft.agent.display_name} does not allow mail to ${draft.blocked_recipients.join(", ")}.`
			: null;
	if (draft.held_by === "policy") return policy ?? "The outbound policy of the agent held this mail.";
	const to = draft.unapproved_recipients.length > 0 ? ` to ${draft.unapproved_recipients.join(", ")}` : "";
	const rule = `Mail of ${draft.agent.display_name} from this mailbox${to} needs an approval.`;
	return policy ? `${rule} ${policy}` : rule;
}

/** The accessible name of a button of a draft. It names the sender and the subject. */
export function decisionLabel(
	decision: "Approve" | "Reject" | "Cancel",
	draft: Pick<PendingDraft, "agent" | "subject">,
): string {
	return `${decision} the mail “${draftSubject(draft)}” of ${draft.agent.display_name}`;
}

/**
 * The toast after an approval. `allowlistAdded` went to the outbound allowlist of an agent, and
 * `approvedAdded` to the approved recipients of the sender in the mailbox. An address in the two lists shows
 * one time.
 */
export function approvedText(
	draft: Pick<PendingDraft, "agent">,
	allowlistAdded: readonly string[],
	approvedAdded: readonly string[] = [],
): string {
	const sent = `The mail of ${draft.agent.display_name} is sent.`;
	const added = [...new Set([...approvedAdded, ...allowlistAdded])];
	if (added.length === 0) return sent;
	return `${sent} ${draft.agent.display_name} can now send mail to ${added.join(", ")} without an approval.`;
}

/** The toast after the send of a person that waits for an approval. It names at most three people. */
export function pendingSendText(approvers: readonly { display_name: string }[]): string {
	const names = approvers.slice(0, 3).map((approver) => approver.display_name);
	const more = approvers.length - names.length;
	const people = more > 0 ? `${names.join(", ")} and ${plural(more, "more person", "more people")}` : listText(names);
	return `Your mail waits for the approval of ${people}. Nothing was sent yet.`;
}

/** "Ada", "Ada or Cy", "Ada, Cy or Grace": one of the people decides. */
function listText(names: readonly string[]): string {
	if (names.length <= 1) return names[0] ?? "a person";
	return `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}

/** The toast after the sender canceled the own draft. */
export const CANCELED_TEXT = "Your mail is canceled. Nothing was sent.";

/** The toast after a rejection. */
export function rejectedText(draft: Pick<PendingDraft, "agent">): string {
	return `The mail of ${draft.agent.display_name} is rejected. Nothing was sent.`;
}

type DraftBodyFacts = Pick<
	NonNullable<PendingDraftDetail["body"]>,
	"html" | "remote_images_blocked" | "html_unreadable"
>;

/**
 * What the review does not show of the HTML part of a draft. The person sees the HTML after the sanitizer,
 * and the recipient gets the HTML of the agent. Null for a draft with only plain text.
 */
export function htmlPartNotice(body: DraftBodyFacts): { text: string; warning: boolean } | null {
	if (body.html_unreadable) {
		return {
			text: "Asterra cannot show the HTML part of this mail. The recipient gets that part. Reject the mail, or change its text: the mail then goes out as plain text.",
			warning: true,
		};
	}
	if (body.html === null) return null;
	const shown =
		"This view shows the HTML part without scripts and remote content. The recipient gets the HTML as the agent wrote it.";
	if (body.remote_images_blocked === 0) return { text: shown, warning: false };
	return {
		text: `${shown} It has ${plural(body.remote_images_blocked, "remote image")}. A remote image tells its server when the recipient opens the mail.`,
		warning: true,
	};
}

/** When a draft that waits expires: "Expires today", "Expires in 1 day", "Expires in 6 days". */
export function expiresText(expiresAt: string, now: number = Date.now()): string {
	const days = Math.floor((Date.parse(expiresAt) - now) / DAY_MS);
	return days <= 0 ? "Expires today" : `Expires in ${plural(days, "day")}`;
}

/**
 * The line on the sent copy of mail that a person approved: "Written by Commander, approved by Jared Wray".
 * Null for each other message.
 */
export function approvalLine(message: Pick<Message, "sent_by" | "approved_by" | "edited">): string | null {
	if (!message.approved_by) return null;
	const writer = message.sent_by?.display_name ?? "an agent";
	const approved = `approved by ${message.approved_by.display_name}`;
	return `Written by ${writer}, ${message.edited ? "changed and " : ""}${approved}`;
}

/** The state of a draft that does not wait, in words. */
export function decidedText(draft: Pick<PendingDraft, "status" | "decided_by" | "reason" | "edited">): string {
	const by = draft.decided_by ? ` by ${draft.decided_by.display_name}` : "";
	switch (draft.status) {
		case "pending":
			return "This mail waits for an approval.";
		case "approved":
			return `Approved${by}${draft.edited ? ", with changes" : ""}. The mail is sent.`;
		case "canceled":
			return "The sender canceled this mail. Nothing was sent.";
		case "rejected":
			if (draft.reason === "expired" && !draft.decided_by) return "This mail expired. Nothing was sent.";
			return `Rejected${by}${draft.reason ? `: ${draft.reason}` : "."} Nothing was sent.`;
	}
}

const LOG_VERBS: Record<DraftLogEntry["action"], string> = {
	created: "wrote the mail",
	approved: "approved the mail",
	edited: "changed the mail",
	rejected: "rejected the mail",
	expired: "ended the mail: it expired",
	canceled: "canceled the mail",
};

/** One entry of the draft log in words: "Jared Wray approved the mail". */
export function logText(entry: Pick<DraftLogEntry, "action" | "actor" | "reason">): string {
	const text = `${entry.actor.display_name} ${LOG_VERBS[entry.action]}`;
	return entry.action === "rejected" && entry.reason ? `${text}: ${entry.reason}` : text;
}

/** The text of an address field of the edit form: the addresses with a comma between them. */
export function addressText(addresses: readonly string[]): string {
	return addresses.join(", ");
}

/**
 * The addresses of an address field of the edit form. A comma, a semicolon or a line break is between two
 * addresses. `invalid` has each entry that is not an email address.
 */
export function parseAddresses(text: string): { addresses: string[]; invalid: string[] } {
	const addresses: string[] = [];
	const invalid: string[] = [];
	for (const entry of text.split(/[,;\n]/)) {
		const trimmed = entry.trim();
		if (trimmed === "") continue;
		const parsed = EmailAddress.safeParse(trimmed);
		if (parsed.success) addresses.push(parsed.data);
		else invalid.push(trimmed);
	}
	return { addresses, invalid };
}

/** The fields of the edit form. */
export interface DraftForm {
	to: string;
	cc: string;
	bcc: string;
	subject: string;
	text: string;
}

/** The edit form of a draft, as its sender wrote the mail. */
export function formOf(draft: Pick<PendingDraft, "to" | "cc" | "bcc" | "subject">, text: string): DraftForm {
	return {
		to: addressText(draft.to),
		cc: addressText(draft.cc),
		bcc: addressText(draft.bcc),
		subject: draft.subject,
		text,
	};
}

type Edits = NonNullable<InputOf<"mail.approve_draft">["edits"]>;

function sameList(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * The edits of the form for `mail.approve_draft`: only the fields that the person changed. `error` tells the
 * first problem of the form. `edits` is null when the form has no change: the person then approves the mail
 * as it is.
 */
export function editsOf(
	draft: Pick<PendingDraft, "to" | "cc" | "bcc" | "subject">,
	text: string,
	form: DraftForm,
): { edits: Edits | null; error: string | null } {
	const lists = { to: parseAddresses(form.to), cc: parseAddresses(form.cc), bcc: parseAddresses(form.bcc) };
	const invalid = [...lists.to.invalid, ...lists.cc.invalid, ...lists.bcc.invalid];
	if (invalid.length > 0) {
		return { edits: null, error: `${invalid.join(", ")} ${invalid.length === 1 ? "is" : "are"} not an email address.` };
	}
	if (lists.to.addresses.length + lists.cc.addresses.length + lists.bcc.addresses.length === 0) {
		return { edits: null, error: "Enter at least one recipient." };
	}
	const edits: Edits = {};
	for (const field of ["to", "cc", "bcc"] as const) {
		if (!sameList(lists[field].addresses, draft[field])) edits[field] = lists[field].addresses;
	}
	if (form.subject !== draft.subject) edits.subject = form.subject;
	if (form.text !== text) edits.text = form.text;
	return { edits: Object.keys(edits).length > 0 ? edits : null, error: null };
}

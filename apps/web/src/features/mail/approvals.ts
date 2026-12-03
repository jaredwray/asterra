import {
	ApiError,
	type DraftLogEntry,
	EmailAddress,
	type InputOf,
	type Message,
	type PendingDraft,
	type PendingDraftDetail,
} from "@asterra/contracts";
import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api.ts";
import { plural } from "../../lib/format.ts";

// A pending draft is mail of an agent that waits for the approval of a person: the outbound policy of the
// agent refused a recipient. This module has the words and the edits of the approval views. The server
// decides who can approve.

const POLL_MS = 60_000;
const DAY_MS = 86_400_000;

/**
 * The drafts that the person can decide now (`mail.list_pending_drafts`), for the count in the sidebar and
 * for the list. Null until the first load. They load again when `refreshKey` grows, each minute, and when the
 * window gets the focus. A failed load keeps the last list.
 */
export function usePendingDrafts(refreshKey: number): { drafts: PendingDraft[] | null; reload: () => Promise<void> } {
	const [drafts, setDrafts] = useState<PendingDraft[] | null>(null);

	const reload = useCallback(async () => {
		try {
			setDrafts((await api.call("mail.list_pending_drafts")).drafts);
		} catch {
			// The next load tries again. A 401 shows the sign-in page through lib/api.ts.
		}
	}, []);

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

	return { drafts, reload };
}

/** True when the sidebar shows the Approvals item: a draft waits, or the view is open. */
export function showApprovals(pending: number, active: boolean): boolean {
	return pending > 0 || active;
}

/**
 * True when the draft has a decision after a failed answer: a different person decided it, the agent canceled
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

/** The accessible name of a button of a draft. It names the agent and the subject. */
export function decisionLabel(decision: "Approve" | "Reject", draft: Pick<PendingDraft, "agent" | "subject">): string {
	return `${decision} the mail “${draftSubject(draft)}” of ${draft.agent.display_name}`;
}

/** The toast after an approval. */
export function approvedText(draft: Pick<PendingDraft, "agent">, allowlistAdded: readonly string[]): string {
	const sent = `The mail of ${draft.agent.display_name} is sent.`;
	if (allowlistAdded.length === 0) return sent;
	return `${sent} ${draft.agent.display_name} can now send mail to ${allowlistAdded.join(", ")} without an approval.`;
}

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
			return "The agent canceled this mail. Nothing was sent.";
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

/** The edit form of a draft, as the agent wrote the mail. */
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

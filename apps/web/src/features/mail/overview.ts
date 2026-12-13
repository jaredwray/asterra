import { ApiError, type Mailbox, type PendingDraft } from "@asterra/contracts";
import { plural } from "../../lib/format.ts";
import { INBOX_PATH, MAIL_PATH } from "../../routes.ts";

// The pure rules of the overview of Mail: the page for a person with more than one mailbox. They have no DOM
// and no network, so apps/web/test checks them.

/** The most unread conversations that a card shows. The search of the mailbox has each one. */
export const OVERVIEW_THREADS = 3;
/** The most mailbox cards that show before "Show more". */
export const OVERVIEW_CARDS = 6;
/** The most agent mailboxes that show before "Show more". */
export const OVERVIEW_AGENTS = 6;
/** The most drafts that wait for an approval that the page shows. The approvals view has each one. */
export const OVERVIEW_APPROVALS = 3;
/** The search of the unread conversations of the inbox of a mailbox. */
export const OVERVIEW_QUERY = "is:unread in:inbox";
/** The time between two reads of the counts of the mailboxes, while the tab is visible. */
export const OVERVIEW_POLL_MS = 60_000;
/** The most reads of the page that run at the same time: the counts and the conversations together. */
export const OVERVIEW_READS = 4;
/** The longest time that the page waits for the counts before it makes the order of the cards. */
export const OVERVIEW_ORDER_WAIT_MS = 4_000;

/** What the page knows about the counts of one card. `gone` is true when the person cannot use the mailbox now. */
export type CardCount =
	| { status: "loading" }
	| { status: "ready"; unread: number; screener: number; version: number }
	| { status: "error"; gone: boolean };

/** True for a mailbox that the person can read and that is not the own mailbox. */
function isOther(mailbox: Mailbox): boolean {
	return mailbox.kind !== "personal" && mailbox.scopes.includes("mail.read");
}

/**
 * True when the person gets the overview: the list of the mailboxes has a mailbox with `mail.read` that is not
 * the own mailbox. It is the rule that gives the sidebar its mailbox rows (`mailboxNav`). False while the list
 * loads.
 */
export function hasOverview(mailboxes: readonly Mailbox[] | null): boolean {
	return mailboxes?.some(isOther) ?? false;
}

/** The path of the Mail link of the rail: the overview for a person with more than one mailbox, else the inbox. */
export function mailHomePath(mailboxes: readonly Mailbox[] | null): string {
	return hasOverview(mailboxes) ? MAIL_PATH : INBOX_PATH;
}

/**
 * The mailboxes of the page, in the order of the sidebar. `cards`: the own mailbox, then the team mailboxes, then
 * the delegated mailboxes. `agents`: the mailboxes of agents and service accounts. A mailbox without `mail.read`
 * is in neither list.
 */
export function overviewMailboxes(mailboxes: readonly Mailbox[] | null): { cards: Mailbox[]; agents: Mailbox[] } {
	const readable = (mailboxes ?? []).filter((mailbox) => mailbox.scopes.includes("mail.read"));
	const own = (mailboxes ?? []).filter((mailbox) => mailbox.kind === "personal").slice(0, 1);
	const ofKind = (kind: Mailbox["kind"]) => readable.filter((mailbox) => mailbox.kind === kind);
	return { cards: [...own, ...ofKind("team"), ...ofKind("delegated")], agents: ofKind("agent") };
}

/** The `mailbox_id` of the mail calls and paths of a card: null for the own mailbox. */
export function cardMailboxId(mailbox: Pick<Mailbox, "id" | "kind">): string | null {
	return mailbox.kind === "personal" ? null : mailbox.id;
}

/** The group of a card in the order of the page. A lower group comes first. */
function group(count: CardCount | undefined): number {
	if (count?.status === "ready") return count.unread > 0 ? 0 : count.screener > 0 ? 1 : 2;
	return count?.status === "error" ? 3 : 2;
}

/**
 * The order of the cards, as ids: the mailboxes with unread mail first, then the ones with senders in the
 * Screener, then the ones that are up to date or that load, then the ones that did not load. In each group, the
 * order of the sidebar (the order of `cards`) stays. A count does not tell which mailbox is more urgent.
 */
export function rankCards(cards: readonly Mailbox[], counts: ReadonlyMap<string, CardCount>): string[] {
	return cards
		.map((mailbox, index) => ({ id: mailbox.id, index, group: group(counts.get(mailbox.id)) }))
		.sort((a, b) => a.group - b.group || a.index - b.index)
		.map((card) => card.id);
}

/**
 * The order of the cards after a change of the list: the order that shows stays, so no card moves below the
 * pointer. A new mailbox goes to the end, and a mailbox that left the list goes away.
 */
export function keepOrder(previous: readonly string[], ranked: readonly string[]): string[] {
	const now = new Set(ranked);
	const kept = previous.filter((id) => now.has(id));
	const known = new Set(kept);
	return [...kept, ...ranked.filter((id) => !known.has(id))];
}

/** The items that show, and the number of items behind "Show more". */
export function shownItems<T>(items: readonly T[], expanded: boolean, max: number): { shown: T[]; more: number } {
	if (expanded || items.length <= max) return { shown: [...items], more: 0 };
	return { shown: items.slice(0, max), more: items.length - max };
}

/** True when a read failed because the person cannot use the mailbox now: the access ended, or it is gone. */
export function isGone(error: unknown): boolean {
	return error instanceof ApiError && (error.code === "forbidden" || error.code === "not_found");
}

/**
 * True when a card must read its unread conversations: it has unread mail, and the mailbox changed since the
 * last read. `readVersion` is the version of the counts at the last read, or null before the first one.
 */
export function needsThreads(count: CardCount | undefined, readVersion: number | null): boolean {
	return count?.status === "ready" && count.unread > 0 && count.version !== readVersion;
}

/** The number of unread conversations without a row. The list can have a row more than the count says after a change. */
export function moreUnread(unread: number, rows: number): number {
	return Math.max(0, unread - rows);
}

/** "A", "A and B", "A, B and C". */
function joinParts(parts: readonly string[]): string {
	if (parts.length <= 1) return parts[0] ?? "";
	return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

export interface SummaryInput {
	/** True while the list of the mailboxes or the counts of the cards load. */
	loading: boolean;
	/** The unread conversations of the inboxes of the cards, together. */
	unread: number;
	/** The cards with unread mail. */
	unreadMailboxes: number;
	/** The drafts that wait for the approval of the person. */
	approvals: number;
	/** The senders that wait in the Screener of the cards, together. */
	screener: number;
	/** The cards that did not load. */
	failed: number;
}

/** The line under the greeting: what waits for the person. A no-break space while the counts load, so the line keeps its height. */
export function summaryLine(input: SummaryInput): string {
	if (input.loading) return " ";
	const parts: string[] = [];
	if (input.unread > 0) {
		parts.push(
			`${plural(input.unread, "unread conversation")} in ${plural(Math.max(1, input.unreadMailboxes), "mailbox", "mailboxes")}`,
		);
	}
	if (input.approvals > 0) parts.push(`${plural(input.approvals, "message")} to approve`);
	if (input.screener > 0) parts.push(`${plural(input.screener, "sender")} in the Screener`);
	const failed = input.failed > 0 ? `${plural(input.failed, "mailbox", "mailboxes")} did not load.` : null;
	if (parts.length === 0) return failed ?? "You are up to date.";
	const line = `You have ${joinParts(parts)}.`;
	return failed ? `${line} ${failed}` : line;
}

/** "12 unread conversations", for a screen reader. */
export function unreadText(count: number): string {
	return plural(count, "unread conversation");
}

/** The text of a count pill: "99+" above 99. */
export function countLabel(count: number): string {
	return count > 99 ? "99+" : String(count);
}

/** The badge of the kind of a mailbox, or null for the own mailbox. */
export function kindBadge(mailbox: Pick<Mailbox, "kind" | "service">): string | null {
	switch (mailbox.kind) {
		case "team":
			return "Shared";
		case "delegated":
			return "Delegated";
		case "agent":
			return mailbox.service ? "Service account" : "Agent";
		default:
			return null;
	}
}

/** The badge of the rights of the person in a mailbox, or null when the person can change it and send from it. */
export function rightsBadge(scopes: readonly string[]): "Read only" | "Read and send" | null {
	if (scopes.includes("mail.modify")) return null;
	return scopes.includes("mail.send") ? "Read and send" : "Read only";
}

/** The name of a card: "My mailbox" for the own mailbox. */
export function cardName(mailbox: Pick<Mailbox, "kind" | "display_name">): string {
	return mailbox.kind === "personal" ? "My mailbox" : mailbox.display_name;
}

/**
 * The accessible name of the link of a card: "Support, shared mailbox, read only, support@example.com, 12 unread
 * conversations". The badges and the count pill that show are hidden from a screen reader, so nothing is read
 * two times.
 */
export function cardLabel(
	mailbox: Pick<Mailbox, "kind" | "display_name" | "address" | "scopes">,
	count: CardCount | undefined,
): string {
	const kind =
		mailbox.kind === "team" ? "shared mailbox" : mailbox.kind === "delegated" ? "the mailbox of a person" : null;
	const rights = rightsBadge(mailbox.scopes)?.toLowerCase() ?? null;
	const unread = count?.status === "ready" ? (count.unread > 0 ? unreadText(count.unread) : "no unread mail") : null;
	return [cardName(mailbox), kind, rights, mailbox.address, unread].filter(Boolean).join(", ");
}

/**
 * The mailbox that a draft goes out from, for the approvals section: null for the own mailbox of its sender, "My
 * mailbox" for the mailbox of the person, the name of a mailbox in the list, or words for its kind.
 */
export function approvalFrom(
	draft: Pick<PendingDraft, "mailbox_id" | "agent">,
	mailboxes: readonly Mailbox[] | null,
	ownId: string,
): string | null {
	if (draft.mailbox_id === draft.agent.principal_id) return null;
	if (draft.mailbox_id === ownId) return "My mailbox";
	const listed = mailboxes?.find((mailbox) => mailbox.id === draft.mailbox_id);
	if (listed) return listed.display_name;
	return draft.mailbox_id.startsWith("tmb_") ? "a team mailbox" : "the mailbox of a person";
}

/** The line about the mail of the person that waits for a different person. */
export function ownDraftsText(count: number): { before: string; link: string } {
	return count === 1
		? { before: "1 message of yours ", link: "waits for an approval" }
		: { before: `${count} messages of yours `, link: "wait for an approval" };
}

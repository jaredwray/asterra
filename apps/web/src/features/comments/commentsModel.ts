import { type Comment, type CommentThread, MENTION_NOT_AFTER } from "@asterra/contracts";
import { linkParts } from "../chat/documentLinks.ts";

// The rules of the comments panel. It has no DOM and no network, so the Node tests can check it.

/**
 * The threads of a tab of the panel. In a doc, the threads with a place come first, in the order of the text, and then
 * the others, oldest first. The threads of a sheet keep their order: `orderThreads` of the sheet page made it.
 */
export function threadsOf(threads: readonly CommentThread[], state: CommentThread["state"]): CommentThread[] {
	const at = (thread: CommentThread) => thread.place?.from ?? Number.POSITIVE_INFINITY;
	// The sort keeps the order of two equal threads, and two threads with no place are equal.
	return threads.filter((thread) => thread.state === state).sort((a, b) => (at(a) === at(b) ? 0 : at(a) - at(b)));
}

/** True when the person can delete the comments: their own, or each one with a role that manages the doc. */
export function canDelete(comments: readonly Pick<Comment, "author">[], ownId: string, manages: boolean): boolean {
	return manages || comments.every((comment) => comment.author.principal_id === ownId);
}

/** The cell of a thread for a person. */
export function cellText(cell: string, tabName: string): string {
	return `${cell} in ${tabName}`;
}

/** The quote for a person: an image is a word, and a long text shows that it goes on. */
export function quoteText(thread: Pick<CommentThread, "quote" | "quote_chars">): string {
	const quote = thread.quote ?? "";
	return `${quote.replaceAll("\uFFFC", "[image]")}${thread.quote_chars > quote.length ? "…" : ""}`;
}

/** A part of the text of a comment: plain text, a web address, or a mention that the server found. */
export interface CommentPart {
	kind: "text" | "link" | "mention";
	text: string;
}

export function commentParts({ text, mentions }: Pick<Comment, "text" | "mentions">): CommentPart[] {
	// The longest label comes first, so "@ada@dock.test" is not "@ada".
	const labels = mentions
		.map((mention) => mention.label)
		.sort((a, b) => b.length - a.length)
		.map((label) => label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	const mention =
		labels.length === 0 ? null : new RegExp(`${MENTION_NOT_AFTER}(@(?:${labels.join("|")}))(?![\\p{L}\\p{N}_@])`, "u");
	return linkParts(text).flatMap((part): CommentPart[] => {
		if (part.href !== null) return [{ kind: "link", text: part.text }];
		const pieces = mention ? part.text.split(mention) : [part.text];
		return pieces
			.map((piece, index): CommentPart => ({ kind: index % 2 === 1 ? "mention" : "text", text: piece }))
			.filter((piece) => piece.text !== "");
	});
}

/**
 * True for the keys that start a comment: `Ctrl+Alt+M`, or `⌥⌘M` on a Mac. With Option, a Mac gives a different character
 * for the key, so the code of the key decides. Windows reports AltGr as Ctrl and Alt: when it types a character, for
 * example `µ` on a German keyboard, the keys are text.
 */
export function isCommentShortcut(event: KeyboardEvent, mac: boolean): boolean {
	if (event.code !== "KeyM" || !event.altKey) return false;
	if (mac) return event.metaKey;
	return event.ctrlKey && !(event.getModifierState("AltGraph") && event.key.toLowerCase() !== "m");
}

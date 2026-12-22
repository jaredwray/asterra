import {
	type ChatBody,
	type ChatBodyBlock,
	DRIVE_LIMITS,
	DRIVE_LINK_ENTRY,
	type InputOf,
	type OutputOf,
	type ResolvedLink,
} from "@asterra/contracts";
import { itemPath, parseRoute } from "../../routes.ts";

// The links in the text of a message. A web address in plain text becomes a link when the message shows, so an
// old message gets its links too. A link to a doc, a sheet or a folder of this Asterra shows the name of the
// document in place of the address. The server tells what the reader can see of it (`drive.resolve_links`): a
// document that the reader cannot open gives no name. This module has no DOM and no network of its own, so
// apps/web/test checks it.

/** A part of a text: plain text, or a web address with its link. */
export interface LinkPart {
	text: string;
	href: string | null;
}

/** A bare web address. It stops at a space and at the marks that often close a sentence, as on the server. */
const BARE_URL = /https?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]}]/gi;

const count = (text: string, mark: string) => text.split(mark).length - 1;

/** The web addresses of a text as links, and the text between them. */
export function linkParts(text: string): LinkPart[] {
	const parts: LinkPart[] = [];
	let last = 0;
	for (const match of text.matchAll(BARE_URL)) {
		const start = match.index;
		let url = match[0];
		// An address can have a pair of brackets at its end, for example the address of a Wikipedia page.
		if (text[start + url.length] === ")" && count(url, "(") > count(url, ")")) url += ")";
		if (!URL.canParse(url)) continue;
		if (start > last) parts.push({ text: text.slice(last, start), href: null });
		parts.push({ text: url, href: url });
		last = start + url.length;
	}
	if (last < text.length || parts.length === 0) parts.push({ text: text.slice(last), href: null });
	return parts;
}

/** A document of this Asterra that a link names. */
export interface DocumentRef {
	/** The key of the document in the store: the space, a slash and the item, as in `drive.resolve_links`. */
	key: string;
	spaceId: string;
	itemId: string;
	kind: "doc" | "sheet" | "folder";
	/** The path of the page of the document. */
	path: string;
}

/** The document that a link names, or null for a link to a different site or a different page. */
export function documentRef(href: string, origin: string): DocumentRef | null {
	const url = URL.canParse(href) ? new URL(href) : null;
	if (url?.origin !== origin) return null;
	const route = parseRoute(url.pathname);
	const found =
		route.page === "doc" || route.page === "sheet"
			? { kind: route.page, spaceId: route.spaceId, itemId: route.itemId }
			: route.page === "drive" && route.view.kind === "folder" && route.view.spaceId && route.view.folderId
				? { kind: "folder" as const, spaceId: route.view.spaceId, itemId: route.view.folderId }
				: null;
	if (!found) return null;
	const key = `${found.spaceId}/${found.itemId}`;
	const path = itemPath({ kind: found.kind, space_id: found.spaceId, id: found.itemId });
	// One entry of a different form refuses the whole call for each message of the page.
	return path === null || !DRIVE_LINK_ENTRY.test(key) ? null : { ...found, key, path };
}

/** The most cards of documents under one message. The text shows the name of each other document. */
export const MAX_DOCUMENT_CARDS = 3;

/** The documents that the links of a message name, each one time, in the order of the text. Code has no link. */
export function messageDocuments(body: ChatBody | undefined, text: string, origin: string): DocumentRef[] {
	const found = new Map<string, DocumentRef>();
	const add = (href: string | null) => {
		const ref = href === null ? null : documentRef(href, origin);
		if (ref && !found.has(ref.key)) found.set(ref.key, ref);
	};
	const walk = (blocks: readonly ChatBodyBlock[]) => {
		for (const block of blocks) {
			if (block.type === "paragraph") {
				for (const node of block.content ?? []) {
					if (node.type !== "text" || (node.marks ?? []).some((mark) => mark.type === "code")) continue;
					const link = (node.marks ?? []).find((mark) => mark.type === "link");
					if (link?.type === "link") add(link.attrs.href);
					else for (const part of linkParts(node.text)) add(part.href);
				}
			} else if (block.type === "blockquote") walk(block.content);
			else if (block.type === "bullet_list" || block.type === "ordered_list") {
				for (const item of block.content) walk(item.content);
			}
		}
	};
	if (body) walk(body.content);
	else for (const part of linkParts(text)) add(part.href);
	return [...found.values()].slice(0, MAX_DOCUMENT_CARDS);
}

/** One call of `drive.resolve_links`. */
type Resolve = (input: InputOf<"drive.resolve_links">) => Promise<OutputOf<"drive.resolve_links">>;

export interface DocumentLinks {
	/** What the server told about a document, or null before the answer and after a failed call. */
	get(key: string): ResolvedLink | null;
	/** Asks for a document that has no answer, or an old one. The view calls the result when it goes away. */
	want(key: string): () => void;
	/** Asks again for each document that a view shows and that has no answer, or an old one. */
	recheck(): void;
	/** Asks again, after a change of who can open the document. The old answer shows until the new one comes. */
	refresh(key: string): void;
	subscribe(listener: () => void): () => void;
	/** False when the views of the store went away: the store then sends no call. */
	setActive(active: boolean): void;
}

/** The age in ms of an answer that a view asks for again. A person can get access, or lose it, at each time. */
export const FRESH_MS = 60_000;

/**
 * The store of the documents that the messages of a page link to. The asks of one render go together: at most
 * `DRIVE_LIMITS.linksPerCall` in one call. After a failed call the message shows the address as a link, and the
 * next `want` or `recheck` asks again.
 */
export function createDocumentLinks(resolve: Resolve, now: () => number = Date.now): DocumentLinks {
	const answers = new Map<string, { link: ResolvedLink; at: number }>();
	const asked = new Set<string>();
	/** The number of views that show each document. */
	const shown = new Map<string, number>();
	const listeners = new Set<() => void>();
	let queue: string[] = [];
	let running = false;
	let active = true;

	function start(): void {
		if (running || !active || queue.length === 0) return;
		running = true;
		setTimeout(() => void run(), 0);
	}

	async function run(): Promise<void> {
		while (active && queue.length > 0) {
			const keys = queue.slice(0, DRIVE_LIMITS.linksPerCall);
			queue = queue.slice(keys.length);
			// An ask during the call asks again after it: a share can change while the server answers.
			for (const key of keys) asked.delete(key);
			try {
				const { links } = await resolve({ links: keys.join(",") });
				for (const link of links) answers.set(`${link.space_id}/${link.item_id}`, { link, at: now() });
				for (const listener of listeners) listener();
			} catch {
				// The text shows the address as a link.
			}
		}
		running = false;
	}

	function ask(key: string): void {
		if (asked.has(key)) return;
		asked.add(key);
		queue.push(key);
		start();
	}

	function askOld(key: string): void {
		const answer = answers.get(key);
		if (!answer || now() - answer.at > FRESH_MS) ask(key);
	}

	return {
		get: (key) => answers.get(key)?.link ?? null,
		want(key) {
			shown.set(key, (shown.get(key) ?? 0) + 1);
			askOld(key);
			return () => {
				const left = (shown.get(key) ?? 1) - 1;
				if (left > 0) shown.set(key, left);
				else shown.delete(key);
			};
		},
		recheck() {
			for (const key of shown.keys()) askOld(key);
		},
		refresh: ask,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		setActive(value) {
			active = value;
			start();
		},
	};
}

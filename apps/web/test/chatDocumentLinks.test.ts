import type { ChatBody, DriveItem, OutputOf, ResolvedLink } from "@asterra/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DocumentCards } from "../src/features/chat/DocumentCards.tsx";
import {
	createDocumentLinks,
	type DocumentLinks,
	documentRef,
	linkParts,
	messageDocuments,
} from "../src/features/chat/documentLinks.ts";
import { MessageBody } from "../src/features/chat/MessageBody.tsx";
import { mentionDirectory } from "../src/features/chat/mentions.ts";
import { DocumentLinksProvider } from "../src/features/chat/useDocumentLinks.ts";

const ORIGIN = "https://work.example.com";
const DRIVE = "drv_01JD0000000000000000000DRV";
const item = (n: number) => `itm_01JD00000000000000000000${String(n).padStart(2, "0")}`;
const url = (n: number, page = "docs") => `${ORIGIN}/${page}/${DRIVE}/${item(n)}`;
const key = (n: number) => `${DRIVE}/${item(n)}`;

const answer = (n: number, change: Partial<ResolvedLink> = {}): ResolvedLink => ({
	space_id: DRIVE,
	item_id: item(n),
	item: { id: item(n), space_id: DRIVE, kind: "doc", name: `Plan ${n}`, role: "viewer", mime_type: null } as DriveItem,
	drive_name: "Handbook",
	audience: "organization",
	...change,
});

const text = (value: string, ...marks: ("code" | "strong" | { href: string })[]): ChatBody => ({
	type: "doc",
	content: [
		{
			type: "paragraph",
			content: [
				{
					type: "text",
					text: value,
					...(marks.length > 0
						? {
								marks: marks.map((mark) =>
									typeof mark === "string" ? { type: mark } : { type: "link" as const, attrs: mark },
								),
							}
						: {}),
				},
			],
		},
	],
});

describe("linkParts", () => {
	it("finds each web address, and leaves the marks of the sentence out of it", () => {
		const links = (value: string) => linkParts(value).flatMap((part) => part.href ?? []);
		expect(links("See https://a.example/x?y=1#z, and (http://b.example/c).")).toEqual([
			"https://a.example/x?y=1#z",
			"http://b.example/c",
		]);
		expect(links("https://en.example.org/wiki/Mercury_(planet)")).toEqual([
			"https://en.example.org/wiki/Mercury_(planet)",
		]);
		expect(links("javascript:alert(1) ftp://a.example a.example https://")).toEqual([]);
		// The parts give the text again, with no lost character.
		const whole = "a https://a.example/@sam b https://b.example!";
		expect(
			linkParts(whole)
				.map((part) => part.text)
				.join(""),
		).toBe(whole);
	});
});

describe("documentRef", () => {
	it("knows a doc, a sheet and a folder of this origin only, with ids that the server accepts", () => {
		expect(documentRef(url(1), ORIGIN)).toEqual({
			key: key(1),
			spaceId: DRIVE,
			itemId: item(1),
			kind: "doc",
			path: `/docs/${key(1)}`,
		});
		expect(documentRef(url(1, "sheets"), ORIGIN)?.kind).toBe("sheet");
		expect(documentRef(url(1, "drive/folders"), ORIGIN)?.kind).toBe("folder");
		for (const other of [
			url(1).replace("work.", "evil."),
			`${ORIGIN}/chat/rm_1`,
			`${ORIGIN}/drive`,
			`${ORIGIN}/docs/drv_1/itm_2`,
			"mailto:ada@example.com",
		]) {
			expect(documentRef(other, ORIGIN)).toBeNull();
		}
	});
});

describe("messageDocuments", () => {
	it("gives each document one time and at most three, and skips code", () => {
		const found = (body: ChatBody | undefined, plain = "") =>
			messageDocuments(body, plain, ORIGIN).map((document) => document.itemId);
		expect(found(text(`${url(1)} ${url(2)} ${url(1)} ${url(3)} ${url(4)}`))).toEqual([item(1), item(2), item(3)]);
		expect(found(text("the plan", { href: url(5) }))).toEqual([item(5)]);
		expect(found(text(url(1), "code"))).toEqual([]);
		// A message from an older server has no body.
		expect(found(undefined, `see ${url(6)}`)).toEqual([item(6)]);
	});
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("the store of the documents", () => {
	it("asks for the documents of one render in one call, and again only when an answer is old", async () => {
		const calls: string[] = [];
		let now = 0;
		const store = createDocumentLinks(
			async ({ links }): Promise<OutputOf<"drive.resolve_links">> => {
				calls.push(links);
				return { links: [answer(1), answer(2)] };
			},
			() => now,
		);
		store.want(key(1));
		store.want(key(2));
		store.want(key(1));
		await flush();
		expect(calls).toEqual([`${key(1)},${key(2)}`]);
		expect(store.get(key(2))?.item?.name).toBe("Plan 2");
		store.want(key(1));
		await flush();
		expect(calls).toHaveLength(1);
		// A person can get access at each time, so an old answer does not stay.
		now = 61_000;
		store.want(key(1));
		await flush();
		expect(calls).toEqual([`${key(1)},${key(2)}`, key(1)]);
	});

	it("asks again for an old answer that a view still shows, and not after the view went away", async () => {
		const calls: string[] = [];
		let now = 0;
		const store = createDocumentLinks(
			async ({ links }) => {
				calls.push(links);
				return { links: [answer(1), answer(2)] };
			},
			() => now,
		);
		store.want(key(1));
		// The link in the text and the card show the same document. One of them stays.
		store.want(key(1))();
		store.want(key(2))();
		await flush();
		store.recheck();
		await flush();
		expect(calls).toHaveLength(1);
		now = 61_000;
		store.recheck();
		await flush();
		expect(calls.slice(1)).toEqual([key(1)]);
	});

	it("shows no answer after a failure, asks again later, and sends nothing after the page closed", async () => {
		let failing = true;
		let calls = 0;
		const store = createDocumentLinks(async () => {
			calls++;
			if (failing) throw new Error("offline");
			return { links: [answer(1)] };
		});
		store.want(key(1));
		await flush();
		expect(store.get(key(1))).toBeNull();
		failing = false;
		store.setActive(false);
		store.want(key(1));
		await flush();
		expect(calls).toBe(1);
		store.setActive(true);
		await flush();
		expect(store.get(key(1))?.audience).toBe("organization");
	});
});

/** The message with the answers of the server that the page has. Without a store, the page is not Chat. */
function render(body: ChatBody, links: ResolvedLink[] | null, inPlace = false): string {
	const mentions = { directory: mentionDirectory([]), memberIds: new Set<string>(), ownId: "prn_1", groups: true };
	const message = createElement(
		"div",
		null,
		createElement(MessageBody, { body, text: "", mentions }),
		createElement(DocumentCards, { body, text: "" }),
	);
	if (links === null) return renderToStaticMarkup(message);
	const store: DocumentLinks = {
		get: (wanted) => links.find((link) => `${link.space_id}/${link.item_id}` === wanted) ?? null,
		want: () => () => {},
		recheck: () => {},
		refresh: () => {},
		subscribe: () => () => {},
		setActive: () => {},
	};
	const value = { store, origin: ORIGIN, inPlace, canShare: true };
	return renderToStaticMarkup(createElement(DocumentLinksProvider, { value }, message));
}

describe("a link in a message", () => {
	// A pasted address has no link mark. It showed as text that nobody could click.
	it("makes a bare address a link that gets no access to the page, and keeps an address in code as text", () => {
		const html = render(text("see https://other.example/@sam."), null);
		expect(html).toContain(
			'<a href="https://other.example/@sam" target="_blank" rel="noopener noreferrer nofollow" class="chat-link">https://other.example/@sam</a>.',
		);
		expect(render(text("https://other.example", "code"), null)).not.toContain("<a");
		expect(render(text("https://other.example", "strong"), null)).toContain("<strong><a ");
	});

	it("shows the name, the drive and the audience of a document that the reader can open", () => {
		const html = render(text(`see ${url(1)}`), [answer(1)]);
		expect(html).not.toContain(`>${url(1)}<`);
		expect(html).toContain('<span class="chat-document-name">Plan 1</span>');
		expect(html).toContain("Doc in Handbook");
		expect(html).toContain("Everyone in the organization");
		// A viewer cannot share, so only an owner or a manager gets the button.
		expect(html).not.toContain("Share Plan 1");
		const owned = answer(1);
		owned.item = { ...(owned.item as DriveItem), role: "manager" };
		expect(render(text(url(1)), [owned])).toContain('aria-label="Share Plan 1"');
	});

	it("shows a lock and no name for a document that the reader cannot open", () => {
		const html = render(text(url(1)), [answer(1, { item: null, drive_name: null, audience: null })]);
		expect(html).toContain('<span class="chat-document-name">Secured document</span>');
		expect(html).toContain("You do not have access.");
		expect(html).not.toContain("Plan 1");
	});

	it("shows the address as a link while the page has no answer, and keeps a text of the author", () => {
		expect(render(text(url(1)), [])).toMatch(new RegExp(`<a class="chat-link"[^>]*>${url(1)}</a>`));
		const named = render(text("the plan", { href: url(1) }), [answer(1)]);
		expect(named).toMatch(/<a class="chat-link"[^>]*>the plan<\/a>/);
		expect(named).toContain("Doc in Handbook");
	});

	it("opens a document in place of the page in the Asterra app, and in a new tab in a browser", () => {
		expect(render(text(url(1)), [answer(1)], true)).not.toContain('target="_blank"');
		expect(render(text(url(1)), [answer(1)])).toContain(`href="/docs/${key(1)}" target="_blank"`);
	});
});

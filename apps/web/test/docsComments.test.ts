import type { CommentThread } from "@asterra/contracts";
import { EditorState, TextSelection } from "prosemirror-state";
import { describe, expect, it } from "vitest";
import {
	canDelete,
	commentParts,
	isCommentShortcut,
	quoteText,
	threadsOf,
} from "../src/features/comments/commentsModel.ts";
import { selectByKey } from "../src/features/docs/commentPlugin.ts";
import { contentToDoc } from "../src/features/docs/schema.ts";

const thread = (id: string, from: number | null, state: CommentThread["state"] = "open") =>
	({ id, state, place: from === null ? null : { from, to: from + 1, block: 0 } }) as CommentThread;

describe("the comments panel", () => {
	it("has the order of the doc, and the threads with no place come last with the oldest first", () => {
		const threads = [thread("a", null), thread("b", 40), thread("c", 3), thread("d", null), thread("e", 1, "resolved")];
		expect(threadsOf(threads, "open").map(({ id }) => id)).toEqual(["c", "b", "a", "d"]);
		expect(threadsOf(threads, "resolved").map(({ id }) => id)).toEqual(["e"]);
	});

	it("offers a delete for the own comments, and for all comments to the person that manages the doc", () => {
		const by = (id: string) => ({ author: { principal_id: id, kind: "human" as const, display_name: id } });
		expect(canDelete([by("ada")], "ada", false)).toBe(true);
		expect(canDelete([by("ada"), by("eve")], "ada", false)).toBe(false);
		expect(canDelete([by("ada"), by("eve")], "ada", true)).toBe(true);
	});

	it.each([
		["Ctrl+Alt+M", false, true, { ctrlKey: true, key: "m" }],
		["AltGr+M that types a character on Windows", false, false, { ctrlKey: true, key: "µ", altGraph: true }],
		["AltGr+M on a keyboard with no character for it", false, true, { ctrlKey: true, key: "m", altGraph: true }],
		["Option+Command+M on a Mac", true, true, { metaKey: true, key: "µ", altGraph: true }],
		["Option+M on a Mac, which types a character", true, false, { key: "µ", altGraph: true }],
	])("starts a comment or keeps the text for %s", (_name, mac, starts, keys) => {
		const event = { code: "KeyM", altKey: true, ctrlKey: false, metaKey: false, ...keys };
		const getModifierState = (state: string) => state === "AltGraph" && "altGraph" in keys;
		expect(isCommentShortcut({ ...event, getModifierState } as unknown as KeyboardEvent, mac)).toBe(starts);
	});

	it("shows an image in a quote as a word, and the end of a long quote", () => {
		expect(quoteText({ quote: "See \uFFFC here", quote_chars: 10 })).toBe("See [image] here");
		expect(quoteText({ quote: "The start", quote_chars: 5000 })).toBe("The start…");
	});

	it("finds the links and the mentions of a comment, and only the mentions that the server found", () => {
		const mentions = [
			{ principal_id: "1", label: "ada" },
			{ principal_id: "2", label: "ada@other.test" },
		];
		const text = "@ada and @ada@other.test, not @adaline or @eve: https://dock.test/@ada";
		expect(commentParts({ text, mentions })).toEqual([
			{ kind: "mention", text: "@ada" },
			{ kind: "text", text: " and " },
			{ kind: "mention", text: "@ada@other.test" },
			{ kind: "text", text: ", not @adaline or @eve: " },
			{ kind: "link", text: "https://dock.test/@ada" },
		]);
	});
});

describe("the keys of a text that is read-only", () => {
	it("select a block, a word, and more or fewer words, and stop at the ends of the doc", () => {
		const block = (text: string) => ({
			type: "paragraph" as const,
			content: text ? [{ type: "text" as const, text }] : [],
		});
		const doc = contentToDoc({ type: "doc", content: ["We launch on 14 May.", "", "The budget is set."].map(block) });
		let state = EditorState.create({ doc });
		const press = (key: string, shift = false) => {
			const next = selectByKey(state, key, shift);
			if (next) state = state.apply(state.tr.setSelection(TextSelection.create(doc, next.from, next.to)));
			return next && doc.textBetween(next.from, next.to, " ");
		};
		expect(press("ArrowDown")).toBe("We launch on 14 May.");
		expect(press("ArrowDown")).toBe("The budget is set.");
		expect(press("ArrowDown")).toBe("The budget is set.");
		expect(press("ArrowUp")).toBe("We launch on 14 May.");
		for (const word of ["We", "launch", "on", "14"]) expect(press("ArrowRight")).toBe(word);
		expect(press("ArrowRight", true)).toBe("14 May.");
		expect(press("ArrowRight", true)).toBe("14 May.  The");
		expect(press("ArrowLeft", true)).toBe("14 May.");
		expect(press("ArrowLeft", true)).toBe("14");
		expect(press("ArrowLeft", true)).toBe("14");
		expect(press("ArrowLeft")).toBe("on");
		expect(press("Enter")).toBeNull();
	});
});

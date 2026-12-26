import type { Node } from "prosemirror-model";
import { Transform } from "prosemirror-transform";
import { describe, expect, it } from "vitest";
import {
	applySteps,
	contentToDoc,
	docSchema,
	docToContent,
	exactDoc,
	isExact,
	mergeDocs,
	stepsBetween,
} from "../src/doc-model/index.ts";
import {
	DOC_LIMITS,
	type DocBlock,
	DocContent,
	type DocInline,
	type DocMark,
	docToMarkdown,
	markdownToDoc,
} from "../src/index.ts";

const ID = "img_01JD3V0Y9XG8Q2W4E6R8T0Y2V4";

/** A generator of numbers from 0 to 1 that gives the same numbers for the same seed. */
function random(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let value = Math.imul(state ^ (state >>> 15), 1 | state);
		value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

const doc = (...blocks: DocBlock[]) => contentToDoc({ type: "doc", content: blocks });
const p = (text = "", ...marks: DocMark[]): DocBlock =>
	text === "" ? { type: "paragraph" } : { type: "paragraph", content: [{ type: "text", text, marks }] };
const list = (...items: string[]): DocBlock => ({
	type: "bullet_list",
	content: items.map((text) => ({ type: "list_item", content: [p(text)] })),
});
const texts = (node: Node | null) => node?.children.map((block) => block.textBetween(0, block.content.size, "/"));

/** A random doc with each node and each mark. The words are few, so many blocks are equal. */
function randomContent(next: () => number, blocks = 6): DocContent {
	const pick = <T>(values: readonly T[]) => values[Math.floor(next() * values.length)] as T;
	const inline = (): DocInline[] =>
		Array.from({ length: Math.floor(next() * 4) }, (): DocInline => {
			if (next() < 0.1) return { type: "hard_break" };
			if (next() < 0.1) {
				return {
					type: "image",
					attrs: {
						id: ID,
						layout: pick(["inline", "wrap_left"]),
						...(next() < 0.5 ? { width: 200, alt: "a  b" } : {}),
						...(next() < 0.5 ? { caption: " c ", crop: { x: 0.123456, y: 0, width: 0.5, height: 1 } } : {}),
					},
				};
			}
			const marks: DocMark[] = [];
			for (const type of ["code", "em", "strong", "underline", "strike"] as const)
				if (next() < 0.2) marks.push({ type });
			if (next() < 0.2) marks.push({ type: "link", attrs: { href: "https://example.com/" } });
			// Two equal marks are valid content.
			if (next() < 0.1) marks.push({ type: "em" });
			return { type: "text", text: pick(["one", "two ", "😀", "a"]), ...(marks.length > 0 ? { marks } : {}) };
		});
	const block = (depth: number): DocBlock => {
		const kind = next();
		const children = () => Array.from({ length: 1 + Math.floor(next() * 2) }, () => block(depth + 1));
		if (depth < 3 && kind < 0.1) return { type: "blockquote", content: children() };
		if (depth < 3 && kind < 0.2) return { type: "bullet_list", content: [{ type: "list_item", content: children() }] };
		if (depth < 3 && kind < 0.3) {
			const content = [{ type: "list_item" as const, content: children() }];
			return next() < 0.5 ? { type: "ordered_list", content } : { type: "ordered_list", attrs: { order: 3 }, content };
		}
		if (kind < 0.35) return { type: "horizontal_rule" };
		if (kind < 0.4)
			return {
				type: "code_block",
				content: [
					{ type: "text", text: "x\n" },
					{ type: "text", text: "y" },
				],
			};
		if (kind < 0.45) return { type: "code_block" };
		if (kind < 0.55) return { type: "heading", attrs: { level: pick([1, 2, 3]) }, content: inline() };
		return { type: "paragraph", content: inline() };
	};
	return { type: "doc", content: Array.from({ length: 1 + Math.floor(next() * blocks) }, () => block(0)) };
}

describe("the exact form of a doc", () => {
	// The server and each editor must make the same document from one content. Without that, a position in a step is
	// wrong on one side.
	it("comes back the same for each node, each mark and each attribute", () => {
		for (let seed = 1; seed <= 300; seed++) {
			const content = randomContent(random(seed));
			expect(DocContent.safeParse(content).error).toBeUndefined();
			const node = contentToDoc(content);
			const stored = docToContent(node);
			expect(DocContent.safeParse(stored).error).toBeUndefined();
			expect(contentToDoc(stored).eq(node), `seed ${seed}`).toBe(true);
			expect(docToContent(contentToDoc(stored))).toEqual(stored);
			expect(isExact(node)).toBe(true);
		}
	});

	// `DocContent` has a limit for one text. A text that grows over it must still save and open.
	it("cuts a text over the limit into parts, and joins them again", () => {
		const long = `${"x".repeat(DOC_LIMITS.textChars - 1)}😀${"y".repeat(DOC_LIMITS.textChars)}`;
		for (const type of ["paragraph", "code_block"]) {
			const node = docSchema.node("doc", null, docSchema.node(type, null, docSchema.text(long)));
			const content = docToContent(node);
			expect(DocContent.safeParse(content).error).toBeUndefined();
			expect(contentToDoc(content).eq(node)).toBe(true);
		}
	});

	it("finds each value that the content does not keep", () => {
		const { nodes, marks } = docSchema;
		const text = docSchema.text("a");
		const wrong: Node[] = [
			nodes.heading.create({ level: "2" }, text),
			nodes.ordered_list.create({ order: -1 }, nodes.list_item.create(null, nodes.paragraph.create())),
			nodes.paragraph.create(null, docSchema.text("a", [marks.link.create({ href: "javascript:alert(1)" })])),
			nodes.paragraph.create(null, nodes.image.create({ id: "src:https://example.com/a.png" })),
			nodes.paragraph.create(null, nodes.image.create({ id: ID, caption: "" })),
			nodes.paragraph.create(null, nodes.image.create({ id: ID, crop: { x: 0.12345, y: 0, width: 0.5, height: 1 } })),
		];
		for (const block of wrong) {
			const node = nodes.doc.create(null, nodes.blockquote.create(null, block));
			expect(isExact(node), JSON.stringify(block)).toBe(false);
			expect(exactDoc(node).eq(node)).toBe(false);
			expect(isExact(exactDoc(node))).toBe(true);
		}
	});
});

describe("the steps between two docs", () => {
	it("make the new doc from the old one, also from their JSON form", () => {
		for (let seed = 1; seed <= 300; seed++) {
			const next = random(seed);
			const before = randomContent(next);
			// The new doc keeps some blocks of the old one, so the steps are not one replace of the full doc.
			const after = randomContent(next).content.concat(before.content.filter(() => next() < 0.7));
			const from = contentToDoc(before);
			const to = doc(...after);
			const steps = stepsBetween(from, to);
			const result = applySteps(from, JSON.parse(JSON.stringify(steps)) as unknown[]);
			expect(result.eq(to), `seed ${seed}`).toBe(true);
			expect(steps.length === 0).toBe(from.eq(to));
		}
	});

	// The cursor of a person moves when a step replaces the text around it.
	it("do not touch the text that stays", () => {
		const before = doc(p("Hello world"), p("same"), list("one", "two"));
		const after = doc(p("Hello big world"), p("same"), list("one", "two!"));
		const tr = new Transform(before);
		for (const step of stepsBetween(before, after)) tr.step(step);
		expect(tr.steps).toHaveLength(2);
		// The end of "world", the start of "same" and the "n" of "one" are at the same text as before.
		for (const pos of [12, 14, 24]) {
			const mapped = tr.mapping.mapResult(pos);
			expect(mapped.deleted).toBe(false);
			expect(tr.doc.textBetween(mapped.pos - 1, mapped.pos + 1, "|")).toBe(before.textBetween(pos - 1, pos + 1, "|"));
		}
	});

	it("are one step for two large docs with no common block, in a short time", () => {
		const many = (name: string) => doc(...Array.from({ length: 3000 }, (_, n) => p(`${name} ${n}`)));
		const steps = stepsBetween(many("a"), many("b"));
		expect(steps).toHaveLength(1);
	});
});

describe("the merge of two changes", () => {
	const merge = (base: Node, current: Node, target: Node) => mergeDocs(base, current, target, { markdown: false });

	it("keeps the changes of the two sides in different blocks", () => {
		const base = doc(p("one"), p("two"), p("three"), p("four"));
		const current = doc(p("one, by Ada"), p("two"), p("new, by Ada"), p("three"), p("four"));
		const target = doc(p("one"), p("two"), p("four, by the agent"), p("five, by the agent"));
		const result = merge(base, current, target);
		expect(texts(result.doc)).toEqual([
			"one, by Ada",
			"two",
			"new, by Ada",
			"four, by the agent",
			"five, by the agent",
		]);
	});

	it("reports each block that the two sides changed, and changes nothing", () => {
		const base = doc(p("one"), p("two"), list("a", "b"), p("four"));
		const edited = (index: number, text: string) =>
			doc(...docToContent(base).content.map((block, at) => (at === index ? p(text) : block)));
		expect(merge(base, edited(1, "x"), edited(1, "y"))).toEqual({ doc: null, conflicts: [1] });
		// A list is one block, also for changes of different items.
		const lists = (...items: string[]) => doc(p("one"), p("two"), list(...items), p("four"));
		expect(merge(base, lists("a!", "b"), lists("a", "b!")).conflicts).toEqual([2]);
		// One side deletes a block that the other side changed.
		expect(merge(base, edited(3, "x"), doc(p("one"), p("two"), list("a", "b"))).conflicts).toEqual([3]);
		// Two different inserts at the same place.
		const insert = (text: string) => doc(p("one"), p(text), p("two"), list("a", "b"), p("four"));
		expect(merge(base, insert("x"), insert("y")).conflicts).toEqual([1]);
	});

	it("takes the same change of the two sides one time", () => {
		const base = doc(p("one"), p("two"), p("three"));
		const target = doc(p("one"), p("new"), p("two"), p("three!"));
		const result = merge(base, target, target);
		expect(result.doc?.eq(target)).toBe(true);
	});

	it("gives a doc with one block when the two sides together delete each block", () => {
		const result = merge(doc(p("one"), p("two")), doc(p("two")), doc(p("one")));
		expect(texts(result.doc)).toEqual([""]);
	});

	// Each side writes words that the other side does not have. A merge must keep each new word of the two sides.
	it("loses no new text of a side, for random changes", () => {
		let merged = 0;
		let refused = 0;
		for (let seed = 1; seed <= 1500; seed++) {
			const next = random(seed);
			const base = randomContent(next, 10).content;
			const change = (side: string): DocBlock[] => {
				const blocks = [...base];
				for (let i = 0; i < 1 + next() * 2; i++) {
					const at = Math.floor(next() * blocks.length);
					const words = p(`${side}${seed}.${i}`);
					const kind = next();
					if (kind < 0.5) blocks.splice(at, 1, words);
					else if (kind < 0.8) blocks.splice(at, 0, words);
					else if (blocks.length > 1) blocks.splice(at, 1);
				}
				return blocks;
			};
			const current = doc(...change("person"));
			const target = doc(...change("agent"));
			const result = merge(doc(...base), current, target);
			if (result.doc === null) {
				refused++;
				continue;
			}
			merged++;
			const words = (node: Node) => node.textContent.match(/(?:person|agent)\d+\.\d/g) ?? [];
			expect(words(result.doc).sort(), `seed ${seed}`).toEqual([...words(current), ...words(target)].sort());
		}
		// The two results must happen often, or the test shows nothing.
		expect(merged).toBeGreaterThan(300);
		expect(refused).toBeGreaterThan(100);
	});

	describe("from Markdown", () => {
		const underline = p("under", { type: "underline" });
		const base = doc(p("one"), underline, p(), p("three"), list("a", "b"));
		const change = (edit: (markdown: string) => string) => {
			const markdown = edit(docToMarkdown(docToContent(base)));
			return contentToDoc(markdownToDoc(markdown, { images: true }));
		};
		const fromMarkdown = (current: Node, target: Node) => mergeDocs(base, current, target, { markdown: true });

		it("keeps the underline and the empty paragraph of the blocks that the caller did not change", () => {
			const current = doc(p("one, by Ada"), underline, p(), p("three"), list("a", "b"));
			const result = fromMarkdown(
				current,
				change((markdown) => `${markdown.replace("three", "3")}\nend\n`),
			);
			expect(texts(result.doc)).toEqual(["one, by Ada", "under", "", "3", "a/b", "end"]);
			expect(result.doc?.child(1).firstChild?.marks.map((mark) => mark.type.name)).toEqual(["underline"]);
		});

		it("changes nothing when the caller sends back what it read", () => {
			expect(
				fromMarkdown(
					base,
					change((markdown) => markdown),
				).doc?.eq(base),
			).toBe(true);
		});

		// Markdown does not show the empty paragraph, so the lists would read back as one list.
		it("keeps two lists with an empty paragraph between them", () => {
			const item = (text: string, type: "bullet_list" | "ordered_list"): DocBlock => ({
				type,
				content: [{ type: "list_item", content: [p(text, { type: "underline" })] }],
			});
			for (const type of ["bullet_list", "ordered_list"] as const) {
				const lists = doc(item("a", type), p(), p(), item("b", type), p("far"));
				const markdown = docToMarkdown(docToContent(lists)).replace("far", "FAR");
				const target = contentToDoc(markdownToDoc(markdown, { images: true }));
				const result = mergeDocs(lists, lists, target, { markdown: true });
				expect(result.doc?.eq(doc(item("a", type), p(), p(), item("b", type), p("FAR")))).toBe(true);
			}
		});

		it("changes nothing for each random doc that comes back as it was read", () => {
			for (let seed = 1; seed <= 1000; seed++) {
				const node = contentToDoc(randomContent(random(seed)));
				const target = contentToDoc(markdownToDoc(docToMarkdown(docToContent(node)), { images: true }));
				expect(mergeDocs(node, node, target, { markdown: true }).doc?.eq(node), `seed ${seed}`).toBe(true);
			}
		});

		it("puts the first text in the place of the empty paragraph of a new doc", () => {
			const written = contentToDoc(markdownToDoc("Hello", { images: true }));
			expect(texts(mergeDocs(doc(p()), doc(p()), written, { markdown: true }).doc)).toEqual(["Hello"]);
			// An empty Markdown removes the text, and not the empty paragraph.
			const empty = contentToDoc(markdownToDoc("", { images: true }));
			expect(texts(mergeDocs(doc(p("a")), doc(p("a")), empty, { markdown: true }).doc)).toEqual([""]);
		});

		it("reports a block that the two sides changed, with its index in the base", () => {
			const current = doc(p("one"), underline, p(), p("three, by Ada"), list("a", "b"));
			expect(
				fromMarkdown(
					current,
					change((markdown) => markdown.replace("three", "3")),
				).conflicts,
			).toEqual([3]);
		});
	});
});

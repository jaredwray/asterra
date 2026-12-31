import {
	DOC_SOCKET_CLOSE,
	DOC_SOCKET_LIMITS,
	type DocContent,
	type DocSocketEvent,
	type DocSocketRequest,
} from "@asterra/contracts";
import { docText, docToContent, mergeDocs, rebaseBatch, stepOf, stepsBetween } from "@asterra/contracts/doc-model";
import { history, redo, undo } from "prosemirror-history";
import type { Node } from "prosemirror-model";
import { type Command, EditorState, TextSelection, type Transaction } from "prosemirror-state";
import { Transform } from "prosemirror-transform";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SocketHandlers } from "../src/features/chat/socket.ts";
import { imagePlugins } from "../src/features/docs/imagePlugin.ts";
import { DocImages } from "../src/features/docs/images.ts";
import { CLOSE_MS, FALLBACK_MS, LiveDoc, type LiveState, POLL_MS, SAVE_DELAY_MS } from "../src/features/docs/live.ts";
import { cursorsPlugin, localSteps, localStepsPlugin, remoteCursors } from "../src/features/docs/livePlugin.ts";
import { contentToDoc, schema } from "../src/features/docs/schema.ts";

type Step = ReturnType<typeof stepOf>;
type Batch = Extract<DocSocketEvent, { type: "steps" }>;

const p = (text: string): DocContent["content"][number] => ({
	type: "paragraph",
	...(text ? { content: [{ type: "text", text }] } : {}),
});
const docOf = (...texts: string[]) => contentToDoc({ type: "doc", content: texts.map(p) });
const texts = (doc: Node) => doc.children.map((block) => block.textContent);

/** The object of a doc: it has the order of the changes. The real one has its tests in apps/dock. */
class Server {
	doc = docOf("One.", "Two.", "Three.");
	revision = 10;
	/** False while no connection opens. */
	up = true;
	/** False while the calls of operations get no answer. The server still does their work. */
	answers = true;
	/** True to refuse each batch with this code. */
	refuse: "moving" | "rate_limited" | "invalid" | null = null;
	saves = 0;
	/** The client id that each save gave. */
	saved: (string | null)[] = [];
	/** The revision that a restore from a backup gave the doc. */
	restoredAt = 0;
	opened: string[] = [];
	private readonly batches: { before: Node; steps: Step[]; event: Batch }[] = [];
	private readonly sockets = new Map<SocketHandlers, string>();
	private clients = 0;

	connect = (path: string, handlers: SocketHandlers) => {
		this.opened.push(path);
		const query = new URL(path, "https://dock.test").searchParams;
		const resumed = query.get("resume_id");
		queueMicrotask(() => {
			if (!this.up) return handlers.close(1006);
			const id = resumed ?? `client-${++this.clients}`;
			this.sockets.set(handlers, id);
			const from = this.batches.findIndex((batch) => batch.event.base_revision === Number(query.get("revision")));
			const batches = Number(query.get("revision")) === this.revision ? [] : from < 0 ? null : this.batches.slice(from);
			this.send(handlers, {
				type: "hello",
				protocol: 1,
				revision: this.revision,
				role: "editor",
				client_id: id,
				resume_id: id,
				content: resumed && batches ? null : docToContent(this.doc),
				batches: resumed && batches ? batches.map(({ event }) => event) : null,
				restored: resumed !== null && Number(query.get("revision")) < this.restoredAt,
			});
		});
		return {
			send: (data: string) => {
				if (data === "ping") return handlers.message("pong");
				if (!this.sockets.has(handlers)) throw new Error("the socket is closed");
				this.frames.push(JSON.parse(data) as DocSocketRequest);
				this.take(handlers, JSON.parse(data) as DocSocketRequest);
			},
			close: () => void this.sockets.delete(handlers),
		};
	};

	frames: DocSocketRequest[] = [];

	send(handlers: SocketHandlers, event: DocSocketEvent) {
		queueMicrotask(() => {
			if (this.sockets.has(handlers)) handlers.message(JSON.stringify(event));
		});
	}

	sendAll(event: DocSocketEvent) {
		for (const handlers of this.sockets.keys()) this.send(handlers, event);
	}

	closeAll(code: number) {
		for (const handlers of [...this.sockets.keys()]) {
			this.sockets.delete(handlers);
			handlers.close(code);
		}
	}

	restore(doc: Node) {
		this.doc = doc;
		this.revision += 10;
		this.restoredAt = this.revision;
		this.forget();
	}

	/** Forgets the changes, as the real log does after some days. */
	forget() {
		this.batches.length = 0;
	}

	change(steps: Step[], client: string | null, except?: SocketHandlers) {
		const before = this.doc;
		for (const step of steps) this.doc = step.apply(this.doc).doc as Node;
		const event: Batch = {
			type: "steps",
			base_revision: this.revision,
			steps: steps.map((step) => step.toJSON()),
			client_id: client,
			author: { principal_id: "prn_eve", kind: "human", display_name: "Eve" },
		};
		this.batches.push({ before, steps, event });
		this.revision += steps.length;
		for (const handlers of this.sockets.keys()) if (handlers !== except) this.send(handlers, event);
	}

	/** A change of a different person. */
	edit(change: (tr: Transform) => void) {
		const tr = new Transform(this.doc);
		change(tr);
		this.change(tr.steps, null);
	}

	/** The next answer to a batch does not arrive, and the connection ends. */
	loseAnswer = false;

	private take(handlers: SocketHandlers, frame: DocSocketRequest) {
		if (frame.type === "cursor") return;
		if (this.refuse) return this.send(handlers, { type: "refused", code: this.refuse, message: "No." });
		const from = this.batches.findIndex((batch) => batch.event.base_revision === frame.base_revision);
		const newer = from < 0 ? [] : this.batches.slice(from);
		const steps = rebaseBatch(
			newer[0]?.before ?? this.doc,
			frame.steps.map((step) => stepOf(this.doc, step)),
			newer.map((batch) => batch.steps),
		);
		const base = this.revision;
		if (steps.length > 0) this.change(steps, frame.client_id, handlers);
		if (this.loseAnswer) {
			this.loseAnswer = false;
			this.sockets.delete(handlers);
			return queueMicrotask(() => handlers.close(1006));
		}
		this.send(handlers, { type: "ack", base_revision: base, steps: steps.length });
	}

	/** `docs.update` with `on_conflict: "merge"`. A second call with the same base and content changes nothing. */
	private readonly keys = new Set<string>();
	save = async (input: { content: DocContent; baseRevision: number; clientId: string | null }) => {
		const { content, baseRevision, clientId } = input;
		this.saves++;
		this.saved.push(clientId);
		const key = JSON.stringify([baseRevision, content]);
		const target = contentToDoc(content);
		if (!this.keys.has(key)) {
			const from = this.batches.findIndex((batch) => batch.event.base_revision === baseRevision);
			const { doc } = mergeDocs(this.batches[from]?.before ?? this.doc, this.doc, target, { markdown: false });
			if (!doc) throw Object.assign(new Error("Somebody changed the same blocks."), { kind: "conflict" });
			this.keys.add(key);
			const steps = stepsBetween(this.doc, doc);
			if (steps.length > 0) this.change(steps, null);
		}
		if (!this.answers) throw Object.assign(new Error("No connection."), { kind: "unknown" });
		return { revision: this.revision, content: this.doc.eq(target) ? null : docToContent(this.doc) };
	};

	read = async () => ({ revision: this.revision, content: docToContent(this.doc) });
}

/** An editor with the plugins of the page, without its view. */
class Page {
	state: EditorState;
	shown: LiveState | null = null;
	readonly calls: string[] = [];
	readonly live: LiveDoc;
	readonly images = new DocImages({ spaceId: "prn_ada", itemId: "itm_doc" }, async () => {
		throw new Error("no upload in this test");
	});

	constructor(server: Server) {
		this.live = new LiveDoc({
			spaceId: "prn_ada",
			itemId: "itm_doc",
			connect: server.connect,
			save: server.save,
			read: server.read,
			expectImages: (ids) => void this.images.expect(ids),
			kindOf: (error) => (error as { kind?: "conflict" | "unknown" }).kind ?? "refused",
			describe: (error) => (error as Error).message,
			onState: (state) => {
				this.shown = state;
			},
			onMoved: (space) => void this.calls.push(`moved ${space}`),
			onRole: () => void this.calls.push("role"),
			onEnd: () => void this.calls.push("end"),
			onRestored: () => void this.calls.push("restored"),
		});
		this.state = EditorState.create({
			doc: server.doc,
			plugins: [
				localStepsPlugin(),
				cursorsPlugin(),
				history(),
				...imagePlugins({ images: this.images, notify: () => {} }),
			],
		});
		this.live.reset(server.revision);
		this.live.attach(this);
	}

	dispatch = (tr: Transaction) => {
		const { state, transactions } = this.state.applyTransaction(tr);
		this.state = state;
		this.live.changed({
			docChanged: transactions.some((applied) => applied.docChanged),
			selectionSet: transactions.some((applied) => applied.selectionSet),
		});
	};

	/** Types at the end of a block. */
	type(block: number, text: string) {
		this.dispatch(this.state.tr.insertText(text, endOf(this.state.doc, block)));
	}

	run(command: Command) {
		return command(this.state, this.dispatch);
	}

	get texts() {
		return texts(this.state.doc);
	}
}

const endOf = (doc: Node, block: number) =>
	doc.children.slice(0, block + 1).reduce((sum, child) => sum + child.nodeSize, 0) - 1;
const insert = (block: number, text: string) => (tr: Transform) => tr.insert(endOf(tr.doc, block), schema.text(text));
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let server: Server;

beforeEach(() => {
	vi.useFakeTimers();
	server = new Server();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("a live doc", () => {
	it("sends each change and shows the changes of the others, with one batch at a time", async () => {
		const mine = new Page(server);
		const other = new Page(server);
		await wait(0);
		mine.type(0, " A");
		other.type(0, " B");
		mine.type(1, " A");
		expect(mine.shown?.save).toBe("saving");
		await wait(2000);
		expect(mine.texts).toEqual(texts(server.doc));
		expect(other.texts).toEqual(texts(server.doc));
		expect(mine.texts[0]).toMatch(/^One\.( A B| B A)$/);
		expect(mine.shown?.save).toBe("saved");
		// The two changes of this page in one moment are two batches at most.
		const id = "client-1";
		const sent = server.frames.filter((frame) => frame.type === "steps" && frame.client_id === id);
		expect(sent.length).toBeLessThanOrEqual(2);
		expect(server.saves).toBe(0);
	});

	it("takes back only the text of this person with Undo", async () => {
		const mine = new Page(server);
		await wait(0);
		mine.type(0, " Mine.");
		// The text of the other person arrives while the change is on its way, and again later.
		server.edit(insert(1, " Theirs."));
		await wait(1000);
		server.edit((tr) => tr.insert(1, schema.text("Start. ")));
		await wait(1000);
		expect(mine.texts).toEqual(["Start. One. Mine.", "Two. Theirs.", "Three."]);
		expect(mine.run(undo)).toBe(true);
		await wait(1000);
		expect(mine.texts).toEqual(["Start. One.", "Two. Theirs.", "Three."]);
		expect(mine.run(undo)).toBe(false);
		expect(mine.run(redo)).toBe(true);
		await wait(1000);
		expect(texts(server.doc)).toEqual(["Start. One. Mine.", "Two. Theirs.", "Three."]);
	});

	it("tells the person about text that is gone, because somebody replaced its part of the doc", async () => {
		const mine = new Page(server);
		await wait(0);
		server.closeAll(1006);
		mine.type(1, " Mine");
		mine.type(1, " too.");
		mine.type(2, " Stays.");
		// This text is in the replaced part, but this person deleted it again.
		const place = endOf(mine.state.doc, 0);
		mine.type(0, " Typo.");
		mine.dispatch(mine.state.tr.delete(place, place + 6));
		// A restore of a version replaces the first two blocks.
		server.edit((tr) =>
			tr.replaceWith(0, endOf(tr.doc, 1) + 1, [docOf("Old one.").child(0), docOf("Old two.").child(0)]),
		);
		await wait(FALLBACK_MS - 1);
		expect(mine.texts).toEqual(["Old one.", "Old two.", "Three. Stays."]);
		expect(mine.texts).toEqual(texts(server.doc));
		expect(mine.shown?.removed).toBe("Mine too.");
		mine.live.forgetRemoved();
		expect(mine.shown?.removed).toBe("");
	});

	it("tells nothing when the text has its place after a change of somebody else", async () => {
		const mine = new Page(server);
		await wait(0);
		server.closeAll(1006);
		mine.type(1, " Mine.");
		server.edit((tr) => tr.insert(endOf(tr.doc, 1) - 2, schema.text("Theirs")));
		server.edit((tr) => tr.delete(1, 3));
		await wait(FALLBACK_MS - 1);
		expect(mine.texts[1]).toContain("Mine.");
		expect(mine.shown?.removed).toBe("");
	});

	it("keeps the cursor before the text that a different person types at it", async () => {
		const mine = new Page(server);
		await wait(0);
		mine.dispatch(mine.state.tr.setSelection(TextSelection.create(mine.state.doc, endOf(mine.state.doc, 0))));
		server.edit(insert(0, " Theirs."));
		await wait(0);
		mine.dispatch(mine.state.tr.insertText(" Mine."));
		await wait(1000);
		expect(texts(server.doc)[0]).toBe("One. Mine. Theirs.");
	});

	it("shows the cursor of a different editor at its text, with changes of this page that wait", async () => {
		const mine = new Page(server);
		await wait(0);
		const eve = {
			principal_id: "prn_eve",
			kind: "human",
			display_name: "Eve",
			client_id: "eve",
			role: "editor",
		} as const;
		server.sendAll({ type: "editors", editors: [eve] });
		await wait(0);
		server.refuse = "moving";
		mine.type(0, " Mine.");
		// The place is in the document of the server, which does not have the change.
		const place = endOf(server.doc, 1);
		server.sendAll({ type: "cursor", client_id: "eve", revision: server.revision, anchor: place, head: place });
		await wait(0);
		expect(remoteCursors(mine.state).get("eve")).toMatchObject({ name: "Eve", head: endOf(mine.state.doc, 1) });
		server.edit(insert(1, "!"));
		await wait(0);
		expect(remoteCursors(mine.state).get("eve")?.head).toBe(endOf(mine.state.doc, 1));
		server.sendAll({ type: "editors", editors: [] });
		await wait(0);
		expect(remoteCursors(mine.state).size).toBe(0);
	});

	it("shows an image that a different person adds, and does not start a copy of it", async () => {
		const mine = new Page(server);
		await wait(0);
		const image = schema.nodes.image.create({ id: "att_01JD0000000000000000000000", width: 200 });
		server.edit((tr) => tr.insert(endOf(tr.doc, 0), image));
		await wait(0);
		mine.type(0, " Next to it.");
		await wait(1000);
		expect(mine.state.doc.eq(server.doc)).toBe(true);
		expect(server.doc.child(0).childCount).toBe(3);
	});

	it("sends a mark on a very long selection as few steps", async () => {
		server.doc = docOf(...Array.from({ length: 2100 }, (_value, index) => `Line ${index}`));
		const mine = new Page(server);
		await wait(0);
		mine.dispatch(mine.state.tr.addMark(0, mine.state.doc.content.size, schema.marks.strong.create()));
		await wait(1000);
		const [frame] = server.frames.filter((one) => one.type === "steps");
		expect(frame?.type === "steps" && frame.steps.length).toBeLessThanOrEqual(2000);
		expect(server.doc.eq(mine.state.doc)).toBe(true);
		expect(mine.run(undo)).toBe(true);
		await wait(1000);
		expect(docText(docToContent(server.doc))).toContain("Line 2099");
		expect(server.doc.eq(mine.state.doc)).toBe(true);
	});
});

describe("two large changes while a batch is on its way", () => {
	it("go out as one batch that the server can read", async () => {
		const mine = new Page(server);
		await wait(0);
		mine.type(0, " Small.");
		const large = (letter: string) => {
			const { doc: now, tr } = mine.state;
			mine.dispatch(tr.insertText(letter.repeat(700_000), 1, endOf(now, 0)));
		};
		large("a");
		large("b");
		await wait(1000);
		const sizes = server.frames.map((frame) => JSON.stringify(frame).length);
		expect(Math.max(...sizes)).toBeLessThanOrEqual(DOC_SOCKET_LIMITS.frameChars);
		expect(texts(server.doc)[0]).toBe("b".repeat(700_000));
		expect(mine.shown?.save).toBe("saved");
	});
});

describe("a lost connection", () => {
	it("adds the text one time when the answer to a batch does not arrive", async () => {
		const mine = new Page(server);
		await wait(0);
		server.loseAnswer = true;
		mine.type(0, " Once.");
		mine.type(1, " Later.");
		await wait(0);
		mine.type(0, " More.");
		await wait(3000);
		expect(server.opened.at(-1)).toContain("resume_id=client-1&revision=10");
		expect(texts(server.doc)).toEqual(["One. Once. More.", "Two. Later.", "Three."]);
		expect(mine.texts).toEqual(texts(server.doc));
	});

	it("saves with docs.update and reads the doc each 15 seconds while no socket opens", async () => {
		server.up = false;
		const mine = new Page(server);
		mine.type(0, " Mine.");
		expect(mine.shown?.save).toBe("unsaved");
		// A change of a different person in a different block, from before the save.
		server.edit(insert(2, " Theirs."));
		await wait(FALLBACK_MS);
		expect(texts(server.doc)).toEqual(["One. Mine.", "Two.", "Three. Theirs."]);
		expect(mine.texts).toEqual(texts(server.doc));
		expect(mine.shown?.save).toBe("saved");
		server.edit(insert(1, " Theirs too."));
		await wait(POLL_MS);
		expect(mine.texts).toEqual(texts(server.doc));
		mine.type(1, " And mine.");
		await wait(SAVE_DELAY_MS);
		expect(texts(server.doc)[1]).toBe("Two. Theirs too. And mine.");
		// The socket comes back, and the next change uses it.
		const { saves } = server;
		server.up = true;
		mine.live.wake();
		await wait(100);
		mine.type(2, " Live.");
		await wait(1000);
		expect(server.saves).toBe(saves);
		expect(texts(server.doc)[2]).toBe("Three. Theirs. Live.");
	});

	it("adds the text one time when a save with no answer reached the server and the socket comes back", async () => {
		server.up = false;
		server.answers = false;
		const mine = new Page(server);
		mine.type(0, " Once.");
		await wait(FALLBACK_MS);
		expect(mine.shown).toMatchObject({ save: "error", error: "No connection." });
		mine.type(0, " More.");
		server.edit(insert(1, " Theirs."));
		server.up = true;
		server.answers = true;
		mine.live.wake();
		await wait(5000);
		expect(texts(server.doc)).toEqual(["One. Once. More.", "Two. Theirs.", "Three."]);
		expect(mine.texts).toEqual(texts(server.doc));
		expect(mine.shown).toMatchObject({ save: "saved", error: null });
	});

	it("adds the text one time when a batch with no answer reached the server and no socket opens", async () => {
		const mine = new Page(server);
		await wait(0);
		server.loseAnswer = true;
		mine.type(0, " Once.");
		server.up = false;
		await wait(0);
		mine.type(0, " More.");
		await wait(FALLBACK_MS + 2 * SAVE_DELAY_MS);
		expect(texts(server.doc)[0]).toBe("One. Once. More.");
		// Only the save with the batch names the client: the batch must not arrive after it.
		expect(server.saved).toEqual(["client-1", null]);
		expect(mine.texts).toEqual(texts(server.doc));
	});

	it("merges the full content when the server forgot the revision of the page", async () => {
		const mine = new Page(server);
		await wait(0);
		server.up = false;
		server.closeAll(1006);
		mine.type(0, " Mine.");
		server.edit(insert(1, " Theirs."));
		server.forget();
		server.up = true;
		await wait(3000);
		expect(texts(server.doc)).toEqual(["One. Mine.", "Two. Theirs.", "Three."]);
		expect(mine.texts).toEqual(texts(server.doc));
	});

	it("keeps the text and stops when the full content has a different change in the same block", async () => {
		const mine = new Page(server);
		await wait(0);
		server.up = false;
		server.closeAll(1006);
		mine.type(0, " Mine.");
		server.edit(insert(0, " Theirs."));
		server.forget();
		server.up = true;
		await wait(3000);
		expect(mine.shown?.save).toBe("conflict");
		expect(mine.texts[0]).toBe("One. Mine.");
		mine.type(1, " More.");
		await wait(FALLBACK_MS + POLL_MS);
		expect(texts(server.doc)).toEqual(["One. Theirs.", "Two.", "Three."]);
		// The person loads the new version, and the editor shows it.
		mine.live.reset(server.revision);
		mine.state = EditorState.create({ doc: server.doc, plugins: mine.state.plugins });
		mine.live.attach(mine);
		await wait(0);
		mine.type(0, " Again.");
		await wait(1000);
		expect(texts(server.doc)[0]).toBe("One. Theirs. Again.");
	});
});

describe("an answer that is not an ack", () => {
	it("waits for the end of a move or of a limit, and sends the change again", async () => {
		const mine = new Page(server);
		await wait(0);
		server.refuse = "moving";
		mine.type(0, " Mine.");
		await wait(1000);
		expect(mine.shown?.save).toBe("unsaved");
		server.refuse = null;
		server.sendAll({ type: "resume" });
		await wait(500);
		expect(texts(server.doc)[0]).toBe("One. Mine.");
		server.refuse = "rate_limited";
		mine.type(0, " Fast.");
		await wait(500);
		server.refuse = null;
		await wait(1500);
		expect(texts(server.doc)[0]).toBe("One. Mine. Fast.");
	});

	it("starts again one time after an invalid change, then keeps the text and tells the person", async () => {
		const mine = new Page(server);
		await wait(0);
		server.refuse = "invalid";
		mine.type(0, " Mine.");
		await wait(3000);
		expect(server.opened).toHaveLength(2);
		expect(mine.shown).toMatchObject({ save: "error" });
		expect(mine.texts[0]).toBe("One. Mine.");
		server.refuse = null;
		mine.type(0, " More.");
		await wait(1000);
		expect(texts(server.doc)[0]).toBe("One. Mine. More.");
		expect(mine.shown).toMatchObject({ save: "saved", error: null });
	});
});

describe("the end of the access", () => {
	it("keeps the text with the changes that are not saved, and loads the page again without them", async () => {
		const mine = new Page(server);
		const other = new Page(server);
		await wait(0);
		server.refuse = "moving";
		mine.type(0, " Mine.");
		await wait(0);
		server.closeAll(DOC_SOCKET_CLOSE.ended);
		expect(mine.shown?.ended).toBe(true);
		expect(mine.texts[0]).toBe("One. Mine.");
		expect(mine.calls).toEqual([]);
		expect(other.shown?.ended).toBe(false);
		expect(other.calls).toEqual(["end"]);
		await wait(FALLBACK_MS + POLL_MS);
		expect(server.saves).toBe(0);
		expect(server.opened).toHaveLength(2);
	});

	it.each(["viewer", "commenter"] as const)(
		"sends nothing from a %s, and keeps a change that was on its way",
		async (role) => {
			const mine = new Page(server);
			await wait(0);
			server.sendAll({ type: "role", role });
			mine.type(0, " Mine.");
			await wait(1000);
			expect(mine.shown).toMatchObject({ role, save: "error" });
			expect(mine.calls).toEqual(["role"]);
			expect(server.frames.filter((frame) => frame.type === "steps")).toHaveLength(1);
			server.edit(insert(1, " Theirs."));
			await wait(0);
			expect(mine.texts[1]).toBe("Two. Theirs.");
		},
	);

	it("does not put a change on a restored doc, and loads the restored doc when nothing is lost", async () => {
		const mine = new Page(server);
		const other = new Page(server);
		await wait(0);
		server.refuse = "moving";
		mine.type(0, " Mine.");
		await wait(0);
		server.refuse = null;
		server.restore(docOf("Restored."));
		server.closeAll(DOC_SOCKET_CLOSE.restored);
		await wait(FALLBACK_MS + POLL_MS);
		expect(mine.shown?.save).toBe("conflict");
		expect(mine.texts[0]).toBe("One. Mine.");
		expect(other.calls).toEqual(["restored"]);
		expect(texts(server.doc)).toEqual(["Restored."]);
	});
});

describe("a restore while the page has no socket", () => {
	it("does not put the changes of the page on the restored doc", async () => {
		const mine = new Page(server);
		const other = new Page(server);
		await wait(0);
		server.up = false;
		server.closeAll(1006);
		mine.type(0, " Mine.");
		server.restore(docOf("One.", "Two.", "Restored."));
		server.up = true;
		await wait(FALLBACK_MS);
		expect(mine.shown?.save).toBe("conflict");
		expect(mine.texts[0]).toBe("One. Mine.");
		expect(other.calls).toEqual(["restored"]);
		expect(texts(server.doc)).toEqual(["One.", "Two.", "Restored."]);
	});
});

describe("a page that moves or closes", () => {
	it("continues in the new drive with the same client", async () => {
		const mine = new Page(server);
		await wait(0);
		server.refuse = "moving";
		mine.type(0, " Mine.");
		await wait(0);
		server.refuse = null;
		server.sendAll({ type: "moved", space_id: "drv_design" });
		await wait(0);
		server.closeAll(DOC_SOCKET_CLOSE.reconnect);
		await wait(2000);
		expect(server.opened.at(-1)).toMatch(/^\/ws\/documents\/drv_design\/itm_doc\?resume_id=client-1/);
		expect(texts(server.doc)[0]).toBe("One. Mine.");
		expect(mine.calls).toEqual(["moved drv_design"]);
	});

	it("still sends the last changes after the view is gone, with a socket and without one", async () => {
		const mine = new Page(server);
		await wait(0);
		mine.type(0, " First.");
		mine.type(1, " Last.");
		void mine.live.close();
		await wait(CLOSE_MS);
		expect(texts(server.doc)).toEqual(["One. First.", "Two. Last.", "Three."]);

		server.up = false;
		const other = new Page(server);
		await wait(FALLBACK_MS);
		other.type(2, " With no socket.");
		const { opened } = server;
		void other.live.close();
		await wait(0);
		expect(texts(server.doc)[2]).toBe("Three. With no socket.");
		const count = opened.length;
		await wait(60_000);
		expect(server.opened).toHaveLength(count);
		expect(localSteps(other.state)).toHaveLength(1);
	});
});

import type { DocContent, DocSocketEvent, DocSocketResume } from "@asterra/contracts";
import {
	contentToDoc,
	docSchema,
	docText,
	docToContent,
	type PendingStep,
	rebaseSteps,
	stepOf,
} from "@asterra/contracts/doc-model";
import { Transform } from "prosemirror-transform";
import { readSocket, type SocketReader, upgradeDocSocket } from "./helpers.ts";

type Doc = ReturnType<typeof contentToDoc>;
type Step = ReturnType<typeof stepOf>;
type EventOf<T extends DocSocketEvent["type"]> = Extract<DocSocketEvent, { type: T }>;
export type Frame = DocSocketEvent | { closed: number };

/**
 * An editor of a doc for the tests, with no page. It keeps the changes that the server does not have, moves them over
 * the changes of others, and sends one batch at a time. It is the protocol of the web app, without its retries.
 */
export class DocClient {
	readonly reader: SocketReader;
	readonly hello: EventOf<"hello">;
	doc: Doc;
	version: number;
	private pending: PendingStep<null>[] = [];
	/** The count of the first pending steps that are on their way. */
	private sent = 0;
	/** True until the answer to a batch arrives. The batch can have no step left then. */
	private waiting = false;

	private constructor(reader: SocketReader, hello: EventOf<"hello">, from?: DocClient) {
		this.reader = reader;
		this.hello = hello;
		if (hello.content) {
			this.doc = contentToDoc(hello.content);
			this.version = hello.revision;
			return;
		}
		if (!from) throw new Error("the hello has no content for a new client");
		this.doc = from.doc;
		this.version = from.version;
		this.pending = from.pending;
		this.sent = from.sent;
		for (const batch of hello.batches ?? []) {
			if (batch.client_id === hello.client_id) this.confirm(batch.steps.length);
			else this.receive(batch.steps);
		}
		this.sent = 0;
	}

	/** Opens a socket and reads its `hello`. With `from`, the client continues the work of that client. */
	static async open(
		doc: { space_id: string; item_id: string },
		headers: Record<string, string>,
		from?: DocClient,
	): Promise<DocClient> {
		const resume: DocSocketResume | undefined = from && { resumeId: from.hello.resume_id, revision: from.version };
		const reader = readSocket(await upgradeDocSocket(doc, headers, resume));
		return new DocClient(reader, (await reader.next()) as EventOf<"hello">, from);
	}

	get text(): string {
		return docText(docToContent(this.doc));
	}

	get content(): DocContent {
		return docToContent(this.doc);
	}

	/** True until the server answers the last batch. */
	get isWaiting(): boolean {
		return this.waiting;
	}

	/** Changes the doc of the client. The server gets the change with `send`. */
	edit(change: (tr: Transform) => void): this {
		const tr = new Transform(this.doc);
		change(tr);
		for (const [index, step] of tr.steps.entries()) {
			this.pending.push({ step, inverted: step.invert(tr.docs[index] as Doc), origin: null });
		}
		this.doc = tr.doc;
		return this;
	}

	/** Puts text at the end of a block. */
	type(block: number, text: string): this {
		let end = -1;
		for (let index = 0; index <= block; index++) end += this.doc.child(index).nodeSize;
		return this.edit((tr) => tr.insert(end, docSchema.text(text)));
	}

	/** Sends the pending changes, when no batch is on its way. */
	send(): this {
		if (this.waiting || this.pending.length === 0) return this;
		this.waiting = true;
		this.sent = this.pending.length;
		this.raw({
			type: "steps",
			client_id: this.hello.client_id,
			base_revision: this.version,
			steps: this.pending.map(({ step }) => step.toJSON()),
		});
		return this;
	}

	raw(frame: unknown): void {
		this.reader.socket.send(typeof frame === "string" ? frame : JSON.stringify(frame));
	}

	/** The next frame of the server, after the client used it. */
	async next(): Promise<Frame> {
		const frame = (await this.reader.next()) as Frame;
		if ("closed" in frame) return frame;
		if (frame.type === "steps") {
			if (frame.base_revision !== this.version) throw new Error(`${frame.base_revision} is not ${this.version}`);
			this.receive(frame.steps);
		} else if (frame.type === "ack") {
			this.confirm(frame.steps);
		} else if (frame.type === "refused") {
			this.sent = 0;
			this.waiting = false;
		}
		return frame;
	}

	/** The next frame of a type. The client uses each frame before it. */
	async until<T extends DocSocketEvent["type"]>(type: T): Promise<EventOf<T>> {
		for (;;) {
			const frame = await this.next();
			if ("closed" in frame) throw new Error(`the socket closed with ${frame.closed}`);
			if (frame.type === type) return frame as EventOf<T>;
		}
	}

	/** The code of the close. The client uses each frame before it. */
	async closed(): Promise<number> {
		for (;;) {
			const frame = await this.next();
			if ("closed" in frame) return frame.closed;
		}
	}

	/** Sends all changes and waits until the server has them. */
	async flush(): Promise<this> {
		while (this.pending.length > 0 || this.waiting) {
			this.send();
			await this.until("ack");
		}
		return this;
	}

	/** Waits until the client has a revision. */
	async reach(revision: number): Promise<this> {
		while (this.version < revision) await this.next();
		return this;
	}

	private confirm(count: number): void {
		if (count !== this.sent) throw new Error(`the server took ${count} steps, and the client has ${this.sent}`);
		this.pending = this.pending.slice(count);
		this.version += count;
		this.sent = 0;
		this.waiting = false;
	}

	private receive(json: unknown[]): void {
		const steps: Step[] = json.map((step) => stepOf(this.doc, step));
		const tr = new Transform(this.doc);
		// The steps on their way and the others move together. Each one that is gone leaves its group.
		const pending = this.pending.map((entry, index) => ({ ...entry, origin: index < this.sent }));
		const moved = rebaseSteps(pending, steps, tr);
		this.sent = moved.filter((entry) => entry.origin).length;
		this.pending = moved.map((entry) => ({ ...entry, origin: null }));
		this.doc = tr.doc;
		this.version += steps.length;
	}
}

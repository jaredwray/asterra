import type { CommentThread } from "@asterra/contracts";
import type { DocPlace } from "@asterra/contracts/doc-model";
import type { Step } from "prosemirror-transform";
import { ThreadReader, type ThreadReaderOptions, type ThreadsAnswer } from "../comments/threadReader.ts";
import { movePlaces } from "./commentPlugin.ts";

// The comment threads of an open doc. The answer of a read has the places at one revision of the doc, and the editor can be at a different one. So this class keeps the
// last steps of the server: each step is one revision.

/** The steps that it keeps. An older answer makes a new read. */
const KEPT_STEPS = 2000;

export interface LiveCommentsOptions extends Omit<ThreadReaderOptions, "onAnswer"> {
	/** The threads with their places at the revision of the editor. Null when the person cannot read them. */
	show(threads: CommentThread[] | null, places: ReadonlyMap<string, DocPlace | null>): void;
}

export class LiveComments {
	private readonly options: LiveCommentsOptions;
	private readonly reader: ThreadReader;
	private version = 0;
	/** The steps up to `version`, oldest first. */
	private steps: Step[] = [];
	/** The answer of a revision that the editor does not have yet. */
	private waiting: ThreadsAnswer | null = null;
	/** The places of the threads that show, at `version`. */
	private places: ReadonlyMap<string, DocPlace | null> = new Map();

	constructor(options: LiveCommentsOptions) {
		this.options = options;
		this.reader = new ThreadReader({ ...options, onAnswer: (answer) => this.take(answer) });
	}

	/** The editor has a revision, and the steps to it are not known. */
	jump(version: number): void {
		this.version = version;
		this.steps = [];
		if (this.waiting) this.place();
	}

	/** The editor took steps of the server. */
	advance(steps: readonly Step[]): void {
		this.version += steps.length;
		this.steps = [...this.steps, ...steps].slice(-KEPT_STEPS);
		if (this.waiting) this.place();
		else if (this.places.size > 0) {
			const before = this.places;
			this.places = movePlaces(before, steps);
			// The panel tells that the text of a thread is gone.
			if ([...this.places].some(([id, place]) => place === null && before.get(id) !== null)) this.refresh();
		}
	}

	/** Starts or stops the reads. A stop removes the threads from the page at once. */
	allow(allowed: boolean): void {
		this.reader.allow(allowed);
	}

	refresh(): void {
		this.reader.refresh();
	}

	private take(answer: ThreadsAnswer | null): void {
		this.waiting = answer;
		if (answer) {
			this.place();
			return;
		}
		this.places = new Map();
		this.options.show(null, this.places);
	}

	/** Shows the answer when the editor has its revision. */
	private place(): void {
		if (!this.waiting || this.waiting.revision > this.version) return;
		const { revision, threads } = this.waiting;
		this.waiting = null;
		const newer = this.version - revision;
		if (newer > this.steps.length) {
			this.refresh();
			return;
		}
		const places = threads.map(({ id, place }): [string, DocPlace | null] => [
			id,
			place && { from: place.from, to: place.to },
		]);
		this.places = movePlaces(new Map(places), this.steps.slice(this.steps.length - newer));
		this.options.show(threads, this.places);
	}
}

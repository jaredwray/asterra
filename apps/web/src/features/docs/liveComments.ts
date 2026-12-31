import type { CommentThread, OutputOf } from "@asterra/contracts";
import type { DocPlace } from "@asterra/contracts/doc-model";
import type { Step } from "prosemirror-transform";
import { movePlaces } from "./commentPlugin.ts";

// The comment threads of an open doc. The server tells only that the threads changed, and this class then reads them. The
// answer has the places at one revision of the doc, and the editor can be at a different one. So this class keeps the
// last steps of the server: each step is one revision.

/** The steps that it keeps. An older answer makes a new read. */
const KEPT_STEPS = 2000;

/** The wait before a new read, after a read that failed. The server refuses a read while the doc moves, for example. */
const RETRY_MS = 5000;

type Answer = OutputOf<"comments.list">;

export interface LiveCommentsOptions {
	read(): Promise<Answer>;
	/** True for an error that means: the person cannot read the threads now. */
	isRefusal(error: unknown): boolean;
	/** The threads with their places at the revision of the editor. Null when the person cannot read them. */
	show(threads: CommentThread[] | null, places: ReadonlyMap<string, DocPlace | null>): void;
}

export class LiveComments {
	private readonly options: LiveCommentsOptions;
	private version = 0;
	/** The steps up to `version`, oldest first. */
	private steps: Step[] = [];
	/** The answer of a revision that the editor does not have yet. */
	private waiting: Answer | null = null;
	/** The places of the threads that show, at `version`. */
	private places: ReadonlyMap<string, DocPlace | null> = new Map();
	private reading = false;
	private again = false;
	/** False for a person that cannot comment, and after the page closed the doc. */
	private allowed = false;
	private retry: ReturnType<typeof setTimeout> | undefined;

	constructor(options: LiveCommentsOptions) {
		this.options = options;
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
		const had = this.allowed;
		this.allowed = allowed;
		clearTimeout(this.retry);
		if (allowed) this.refresh();
		else if (had) this.clear();
	}

	/** Reads the threads. While a read runs, one more read follows it. */
	refresh(): void {
		if (!this.allowed) return;
		if (this.reading) {
			this.again = true;
			return;
		}
		this.reading = true;
		clearTimeout(this.retry);
		this.options
			.read()
			.then(
				(answer) => {
					if (!this.allowed) return;
					this.waiting = answer;
					this.place();
				},
				(error: unknown) => {
					if (!this.allowed) return;
					// The threads that show stay after a different error, because the person can have a comment in work.
					if (this.options.isRefusal(error)) this.clear();
					else this.retry = setTimeout(() => this.refresh(), RETRY_MS);
				},
			)
			.finally(() => {
				this.reading = false;
				if (!this.again) return;
				this.again = false;
				this.refresh();
			});
	}

	private clear(): void {
		this.waiting = null;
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

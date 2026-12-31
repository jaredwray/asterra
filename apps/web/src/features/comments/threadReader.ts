import type { OutputOf } from "@asterra/contracts";

// The reads of the comment threads of an open doc or sheet. The server tells only that the threads changed. It uses no
// DOM and no React.

/** The wait before a new read, after a read that failed. The server refuses a read while the document moves, for example. */
const RETRY_MS = 5000;

export type ThreadsAnswer = OutputOf<"comments.list">;

export interface ThreadReaderOptions {
	read(): Promise<ThreadsAnswer>;
	/** True for an error that means: the person cannot read the threads now. */
	isRefusal(error: unknown): boolean;
	/** Takes an answer, or null when the person cannot read the threads. */
	onAnswer(answer: ThreadsAnswer | null): void;
}

export class ThreadReader {
	private readonly options: ThreadReaderOptions;
	private reading = false;
	private again = false;
	/** False for a person that cannot comment, and after the page closed the document. */
	private allowed = false;
	private retry: ReturnType<typeof setTimeout> | undefined;

	constructor(options: ThreadReaderOptions) {
		this.options = options;
	}

	/** Starts or stops the reads. A stop removes the threads from the page at once. */
	allow(allowed: boolean): void {
		const had = this.allowed;
		this.allowed = allowed;
		clearTimeout(this.retry);
		if (allowed) this.refresh();
		else if (had) this.options.onAnswer(null);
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
					if (this.allowed) this.options.onAnswer(answer);
				},
				(error: unknown) => {
					if (!this.allowed) return;
					// The threads that show stay after a different error, because the person can have a comment in work.
					if (this.options.isRefusal(error)) this.options.onAnswer(null);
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
}

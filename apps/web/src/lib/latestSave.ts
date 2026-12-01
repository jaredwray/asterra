// Saves one value at a time. A value that comes while a save runs waits. When the save ends, only the last
// value that waits goes to the server. So the server gets the values in order, and the last value wins. The
// mail settings of the shell use it for the Labels section of the sidebar of Mail (`mailSettingsSync.ts`).

export interface LatestSaveHandlers<R> {
	/** Gets the answer of the last save, when no value waits. */
	done: (result: R) => void;
	/** Gets the error of a save that failed. The values that wait are dropped. */
	failed: (error: unknown) => void;
}

export interface LatestSave<T> {
	/** Saves `value` now, or after the save that runs. */
	save(value: T): void;
	/**
	 * Drops the value that waits, and ignores the answer of the save that runs. The page calls it when the
	 * session ends, so a value of one person never goes out with the session of a different person.
	 */
	stop(): void;
}

/** Saves values with `save`, one save at a time. */
export function createLatestSave<T, R>(save: (value: T) => Promise<R>, handlers: LatestSaveHandlers<R>): LatestSave<T> {
	let running = false;
	let stopped = false;
	let waiting: { value: T } | null = null;

	async function run(): Promise<void> {
		running = true;
		try {
			let result: R | undefined;
			while (waiting && !stopped) {
				const { value } = waiting;
				waiting = null;
				result = await save(value);
			}
			if (!stopped) handlers.done(result as R);
		} catch (error) {
			waiting = null;
			if (!stopped) handlers.failed(error);
		} finally {
			running = false;
		}
	}

	return {
		save(value) {
			if (stopped) return;
			waiting = { value };
			if (!running) void run();
		},
		stop() {
			stopped = true;
			waiting = null;
		},
	};
}

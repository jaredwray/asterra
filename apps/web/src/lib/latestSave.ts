// Saves one value at a time. A value that comes while a save runs waits. When the save ends, only the last
// value that waits goes to the server. So the server gets the values in order, and the last value wins. The
// Labels section of the sidebar of Mail uses it (`MailApp.tsx`).

export interface LatestSaveHandlers<R> {
	/** Gets the answer of the last save, when no value waits. */
	done: (result: R) => void;
	/** Gets the error of a save that failed. The values that wait are dropped. */
	failed: (error: unknown) => void;
}

/** Returns a function that saves a value with `save`, one save at a time. */
export function createLatestSave<T, R>(
	save: (value: T) => Promise<R>,
	handlers: LatestSaveHandlers<R>,
): (value: T) => void {
	let running = false;
	let waiting: { value: T } | null = null;

	async function run(): Promise<void> {
		running = true;
		try {
			let result: R | undefined;
			while (waiting) {
				const { value } = waiting;
				waiting = null;
				result = await save(value);
			}
			handlers.done(result as R);
		} catch (error) {
			waiting = null;
			handlers.failed(error);
		} finally {
			running = false;
		}
	}

	return (value) => {
		waiting = { value };
		if (!running) void run();
	};
}

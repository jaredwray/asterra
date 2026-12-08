import { useRef, useState } from "react";

// Loads one thing with one request at a time. A call that comes while a load runs starts no second request:
// one more load runs after it. That load starts after each call, so its answer has each change that a call
// told about. A page that changes mail many times in a short time, for example Focus, then has one request
// for each list, and not one request for each change. The lists of Mail use it (`features/mail/data.ts`).

/**
 * Makes a function that runs `load`, one run at a time. The promise of a call ends after a load that started
 * after the call, or with the error of a load. After an error, the load that waits does not run.
 */
export function createLatestLoad(load: () => Promise<void>): () => Promise<void> {
	let running: Promise<void> | null = null;
	let again = false;

	async function run(): Promise<void> {
		try {
			do {
				again = false;
				await load();
			} while (again);
		} finally {
			// No await comes between the last check of `again` and this line: a later call starts a new run.
			running = null;
			again = false;
		}
	}

	return () => {
		if (running) {
			again = true;
			return running;
		}
		running = run();
		return running;
	};
}

/**
 * `createLatestLoad` for a component. The function stays the same for the life of the component, and each run
 * calls the `load` of the last render. So a load that waits reads the current mailbox, not the mailbox of the
 * render that asked for it.
 */
export function useLatestLoad(load: () => Promise<void>): () => Promise<void> {
	const loadRef = useRef(load);
	loadRef.current = load;
	const [run] = useState(() => createLatestLoad(() => loadRef.current()));
	return run;
}

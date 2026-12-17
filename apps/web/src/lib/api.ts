import { ApiError, createClient, type FetchLike } from "@asterra/contracts";
import { noteAnswer } from "../offline/connection.ts";
import { NeedsConnection, NotSaved, savedData } from "../offline/saved.ts";

type Listener = () => void;

const unauthenticatedListeners = new Set<Listener>();

/** Calls `listener` when an operation call gets 401. Returns a function that removes the listener. */
export function onUnauthenticated(listener: Listener): () => void {
	unauthenticatedListeners.add(listener);
	return () => {
		unauthenticatedListeners.delete(listener);
	};
}

/**
 * Tells the listeners when a request of the session got 401. Each request that does not use the typed
 * client calls it too, for example the upload of a part (`lib/upload.ts`).
 */
export function noteStatus(status: number): void {
	if (status === 401) {
		for (const listener of unauthenticatedListeners) listener();
	}
}

const sessionFetch: FetchLike = async (url, init) => {
	const response = await fetch(url, init);
	noteAnswer();
	noteStatus(response.status);
	return response;
};

const client = createClient({ fetch: sessionFetch });

/**
 * The typed client. Each operation call goes through it. The browser sends the HttpOnly session
 * cookie, because the client sets `credentials: "same-origin"`. In the app with offline mode on, the saved data
 * keeps the answers of the reads of a fixed list, and gives them when the network fails (`offline/saved.ts`). In a
 * browser, the wrapper changes nothing.
 */
export const api: typeof client = { call: savedData().wrap(client.call) };

export function isUnauthenticated(error: unknown): boolean {
	return error instanceof ApiError && error.status === 401;
}

/** A message for a person, from an error that an operation call threw. */
export function errorMessage(error: unknown): string {
	if (error instanceof ApiError) {
		if (error.code === "policy_denied") return `The agent policy does not allow this: ${error.message}`;
		if (error.code === "rate_limited") return "Too many requests. Wait a moment, then try again.";
		return error.message;
	}
	if (error instanceof NeedsConnection || error instanceof NotSaved) return error.message;
	if (error instanceof TypeError) return "Asterra is not available. Examine your connection, then try again.";
	if (error instanceof Error) return error.message;
	return "An unknown error occurred.";
}

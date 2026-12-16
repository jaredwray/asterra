import { api, errorMessage, isUnauthenticated } from "../../lib/api.ts";
import { type OfflineMode, offlineMode } from "../../offline/mode.ts";
import { getSetupStatus, type SetupNeeded } from "../setup/setup.ts";
import { endSession } from "./auth.ts";
import type { Whoami } from "./session.tsx";

export type SessionState =
	| { status: "loading" }
	| { status: "setup"; setup: SetupNeeded }
	| { status: "signed-out"; expired: boolean }
	| { status: "error"; message: string }
	// `offline` is set for a start with no network: the saved answer of `account.whoami` (offline mode).
	| { status: "signed-in"; whoami: Whoami; offline?: { syncedAt: number } };

/** The start call did not get an answer in the time of offline mode. */
class NoAnswer extends Error {}

function within<T>(work: Promise<T>, waitMs: number | null): Promise<T> {
	if (waitMs === null) return work;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new NoAnswer("The server did not answer.")), waitMs);
	});
	return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** True when the server did not answer: a network failure, or no answer in the time of offline mode. */
function noServer(error: unknown): boolean {
	return error instanceof TypeError || error instanceof NoAnswer;
}

/**
 * The session ended. Offline mode deletes the saved data of that session before the sign-in page shows, so the
 * sign-in page never shows together with readable data of the person from before.
 */
export async function endedSession(expired: boolean, offline = offlineMode()): Promise<SessionState> {
	await offline?.sessionEnded();
	return { status: "signed-out", expired };
}

/**
 * The person signs out. The server ends the session: a failure throws to the caller, and the app stays signed in.
 * Offline mode removes the saved app, the saved data and the key of this device in the two cases. With no network,
 * the server cannot end the session, but the person asked that this device keeps nothing.
 */
export async function signOutSession(end = endSession, offline = offlineMode()): Promise<void> {
	try {
		await end();
	} finally {
		await offline?.removeAll();
	}
}

/**
 * Checks setup before session authentication, so an old schema cannot hide recovery. With offline mode on and no
 * answer from the server, the app starts with the saved answer of `account.whoami`. The first contact with the
 * server does the real checks.
 */
export async function loadSession(
	showSetup = true,
	offline: OfflineMode | null = offlineMode(),
): Promise<SessionState> {
	const waitMs = offline ? await offline.startWaitMs() : null;
	try {
		if (showSetup) {
			const setup = await within(getSetupStatus(), waitMs);
			if (setup.setup_needed) {
				await offline?.removeAll();
				return { status: "setup", setup };
			}
		}
		const whoami = await within(api.call("account.whoami"), waitMs);
		// A different person, or offline mode that is not on: the saved data goes before the page shows.
		await offline?.reconcile(whoami);
		return { status: "signed-in", whoami };
	} catch (error) {
		if (isUnauthenticated(error)) return endedSession(false, offline);
		if (offline && noServer(error)) {
			const start = await offline.savedStart();
			if (start) return { status: "signed-in", whoami: start.whoami, offline: { syncedAt: start.syncedAt } };
		}
		return { status: "error", message: errorMessage(error) };
	}
}

// The version rules of offline mode (`apps/client/README.md` › New versions of the web app). With offline mode, a
// window can run a saved build that is older than the build of the instance. It has no DOM, so apps/web/test
// checks it.

export type VersionAction = "none" | "reload" | "notice";

/**
 * What a window does with a new build:
 * - a hidden window with no open work loads the new build by itself;
 * - each other window shows "New version available", and does not load again by itself.
 */
export function versionAction(state: { newVersion: boolean; visible: boolean; openWork: boolean }): VersionAction {
	if (!state.newVersion) return "none";
	return !state.visible && !state.openWork ? "reload" : "notice";
}

export interface VersionWatchDeps {
	/** True when the instance serves a different build than this page. */
	check(): Promise<boolean>;
	visible(): boolean;
	openWork(): boolean;
	reload(): void;
	/** The instance has a new build, and this window shows the notice. */
	onNotice(): void;
	/** The instance has a new build. The service worker keeps its files next to the files of this build. */
	onNewVersion(): void;
	/** Calls `listener` at each `hello` of the events socket. Returns a function that stops. */
	onHello(listener: () => void): () => void;
	/** The window: it sends `online` and `focus`. A test passes an `EventTarget`. */
	target: Pick<EventTarget, "addEventListener" | "removeEventListener">;
	/** The document: it sends `visibilitychange`. */
	visibility: Pick<EventTarget, "addEventListener" | "removeEventListener">;
}

/**
 * Compares the build of this page with the build of the instance at the start, when the network comes back, at
 * each `hello` of the events socket and when the window gets the focus. When the window becomes hidden, it applies
 * the rule again to a new build that it found. Returns a function that stops.
 */
export function startVersionWatch(deps: VersionWatchDeps): () => void {
	let found = false;
	let stopped = false;

	const apply = () => {
		if (stopped || !found) return;
		const action = versionAction({ newVersion: true, visible: deps.visible(), openWork: deps.openWork() });
		if (action === "reload") deps.reload();
		else if (action === "notice") deps.onNotice();
	};

	const check = () => {
		void deps.check().then(
			(newVersion) => {
				if (stopped || !newVersion) return;
				if (!found) deps.onNewVersion();
				found = true;
				apply();
			},
			() => {},
		);
	};

	const events = ["online", "focus"] as const;
	for (const name of events) deps.target.addEventListener(name, check);
	deps.visibility.addEventListener("visibilitychange", apply);
	const stopHello = deps.onHello(check);
	check();
	return () => {
		stopped = true;
		for (const name of events) deps.target.removeEventListener(name, check);
		deps.visibility.removeEventListener("visibilitychange", apply);
		stopHello();
	};
}

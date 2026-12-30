import { isAppPath, parseMeetingCode, SERVICES } from "@asterra/contracts";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { onSessionChange } from "./features/auth/auth.ts";
import { endedSession, loadSession, type SessionState, signOutSession } from "./features/auth/boot.ts";
import { InvitePage } from "./features/auth/InvitePage.tsx";
import { INVITE_PATH } from "./features/auth/invite.ts";
import { SignInPage } from "./features/auth/SignInPage.tsx";
import { type Session, SessionContext } from "./features/auth/session.tsx";
import { draftStorage, forgetOtherDrafts } from "./features/chat/drafts.ts";
import { forgetOtherEmoji } from "./features/chat/frequentEmoji.ts";
import { forgetOthers } from "./features/chat/outboxStore.ts";
import { forgetOtherSearches } from "./features/chat/searchModel.ts";
import { forgetOtherLabelTrees } from "./features/mail/labelTree.ts";
import { publicRefOf } from "./features/public/publicDocuments.ts";
import { SetupPage } from "./features/setup/SetupPage.tsx";
import { currentAccount, onAccountChange, setAccount } from "./lib/account.ts";
import { api, onServiceDisabled, onUnauthenticated } from "./lib/api.ts";
import { syncPushDevices } from "./lib/chatPush.ts";
import { onNativeLock } from "./lib/nativeBridge.ts";
import { setPageTitle } from "./lib/pageTitle.ts";
import { servicesOf } from "./lib/services.ts";
import { ToastProvider } from "./lib/toast.tsx";
import { noteNoAnswer } from "./offline/connection.ts";
import { NativeWorkspacesLink } from "./shell/NativeWorkspacesLink.tsx";
import { Shell } from "./shell/Shell.tsx";

/** While the app runs with no network, it asks the server again this often. */
const RECONNECT_MS = 30_000;

/** The least time between two reads of the list of services, so many refused calls cause one read. */
const SERVICES_READ_MS = 5_000;

// The browser keeps the chat messages of a person that wait for the server, the drafts of the person,
// the counts of the emoji of the person, the recent searches of the person and the collapsed labels of Mail. They go away when the person signs out, and when a different person signs in. This runs
// also when the Chat page did not load.
function forgetOtherPeople(): void {
	void syncPushDevices(currentAccount()).catch(() => {});
	void forgetOthers(currentAccount());
	forgetOtherDrafts(draftStorage(), currentAccount());
	forgetOtherEmoji(draftStorage(), currentAccount());
	forgetOtherSearches(draftStorage(), currentAccount());
	forgetOtherLabelTrees(draftStorage(), currentAccount());
}
onAccountChange(forgetOtherPeople);

// The page of a meeting is a separate chunk. A guest who opens a meeting link loads only it.
const MeetRoomPage = lazy(() =>
	import("./features/meet/MeetRoomPage.tsx").then((module) => ({ default: module.MeetRoomPage })),
);

// The page of a public document is a separate chunk too. Only a visitor who is not signed in loads it.
const PublicDocumentPage = lazy(() =>
	import("./features/public/PublicDocumentPage.tsx").then((module) => ({ default: module.PublicDocumentPage })),
);

/** The code of the meeting of a path `/meet/<code>`, or null. `/meet` alone is the Meet page of the app. */
function meetingCodeOf(pathname: string): string | null {
	const match = /^\/meet\/([^/]+)\/?$/.exec(pathname);
	// `parseMeetingCode` decodes the path, and gives null for a bad percent escape.
	return match ? parseMeetingCode(`/meet/${match[1] as string}`) : null;
}

/**
 * Boot checks setup before session authentication. A setup token also permits a fresh start.
 */
export function App() {
	// A meeting link opens its own page, for a guest without an account and for a member. It needs no session.
	const [meetingCode] = useState(() => meetingCodeOf(window.location.pathname));
	return meetingCode ? (
		<ToastProvider>
			<Suspense
				fallback={
					<div className="boot" aria-live="polite">
						<span className="spinner" aria-hidden="true" />
						<span>Opening the meeting…</span>
					</div>
				}
			>
				<MeetRoomPage code={meetingCode} />
			</Suspense>
		</ToastProvider>
	) : (
		<WorkspaceApp />
	);
}

/** The signed-in app, with its boot, setup, sign-in and invite pages. */
function WorkspaceApp() {
	const [state, setState] = useState<SessionState>({ status: "loading" });
	// An invite link opens its own page, also while somebody is signed in. It leaves the page after the sign-in.
	const [invite, setInvite] = useState(() => window.location.pathname === INVITE_PATH);
	// The doc or the sheet of the first path. A visitor who is not signed in reads it when it is public.
	const [publicRef, setPublicRef] = useState(() => publicRefOf(window.location.pathname));

	/**
	 * Shows a new state. Code outside the signed-in app learns in the same step who the person is now,
	 * so work that waits for the person from before stops before the page can call as the new person.
	 */
	const show = useCallback((next: SessionState) => {
		const alreadySignedOut = currentAccount() === null;
		setAccount(next.status === "signed-in" ? next.whoami.principal.id : null);
		// A session can end while the page is closed. The page then starts with nobody signed in, which
		// is no change of the person, so the listeners do not run. The server told that nobody is signed
		// in: the browser must not keep the text of the person from before.
		if (alreadySignedOut && next.status === "signed-out") forgetOtherPeople();
		// A start with no network: the pages show the saved answers at once.
		if (next.status === "signed-in" && next.offline) noteNoAnswer();
		setState(next);
	}, []);

	// Only the newest load shows its answer. A load from before can still wait for account.whoami with an old
	// cookie, for example the first load when a person accepts an invite link, and its answer must not come last.
	const loadGeneration = useRef(0);
	const load = useCallback(
		async (showSetup = true) => {
			const generation = ++loadGeneration.current;
			const next = await loadSession(showSetup);
			if (generation === loadGeneration.current) show(next);
		},
		[show],
	);

	useEffect(() => {
		const stop = onSessionChange(() => window.location.reload());
		void load();
		return stop;
	}, [load]);

	// Any 401 from an operation call ends the session in the UI. Offline mode deletes the saved data of the session
	// first, so the sign-in page never shows together with readable data of the person.
	useEffect(
		() =>
			onUnauthenticated(() => {
				setAccount(null);
				void endedSession(true).then((ended) =>
					setState((current) => (current.status === "signed-in" ? ended : current)),
				);
			}),
		[],
	);

	// The UI shows signed-out only after the server ended the session. A failure throws to the caller. Offline mode
	// removes the saved app, the saved data and the key of this device, also when the server did not answer.
	const signOut = useCallback(async () => {
		await signOutSession();
		setPublicRef(null);
		show({ status: "signed-out", expired: false });
	}, [show]);

	// A start with no network asks the server again: when the network comes back, when the window gets the focus,
	// and on a timer. The first answer of the server does the real checks.
	const offlineStart = state.status === "signed-in" && state.offline !== undefined;
	useEffect(() => {
		if (!offlineStart) return;
		const retry = () => void load();
		const timer = setInterval(retry, RECONNECT_MS);
		window.addEventListener("online", retry);
		window.addEventListener("focus", retry);
		return () => {
			clearInterval(timer);
			window.removeEventListener("online", retry);
			window.removeEventListener("focus", retry);
		};
	}, [offlineStart, load]);

	// A page that started while the app was locked could not read its saved data. It loads again after the unlock.
	const failed = state.status === "error";
	useEffect(() => {
		if (!failed && !offlineStart) return;
		return onNativeLock(() => void load());
	}, [failed, offlineStart, load]);

	// After a change to the account, for example two-step verification, so each page shows the new value. A
	// late answer applies only to the same person: after a sign-out and a sign-in as somebody else, it is dropped.
	const refresh = useCallback(async () => {
		const whoami = await api.call("account.whoami");
		setState((current) =>
			current.status === "signed-in" && !current.offline && current.whoami.principal.id === whoami.principal.id
				? { status: "signed-in", whoami }
				: current,
		);
	}, []);

	// An admin can turn a service off while the page is open. The first refusal gets the new list of services, so the
	// rail and the pages follow. While a service is off, the focus of the window reads the list again: it can be on.
	const servicesOff =
		state.status === "signed-in" && !state.offline && servicesOf(state.whoami).length < SERVICES.length;
	const lastRefresh = useRef(0);
	useEffect(() => {
		const read = () => {
			if (Date.now() - lastRefresh.current < SERVICES_READ_MS) return;
			lastRefresh.current = Date.now();
			void refresh().catch(() => {});
		};
		const stop = onServiceDisabled(read);
		if (servicesOff) window.addEventListener("focus", read);
		return () => {
			stop();
			window.removeEventListener("focus", read);
		};
	}, [refresh, servicesOff]);

	const session = useMemo<Session | null>(
		() =>
			state.status === "signed-in"
				? {
						whoami: state.whoami,
						signOut,
						refresh,
						...(state.offline ? { offline: { syncedAt: state.offline.syncedAt, retry: () => void load() } } : {}),
					}
				: null,
		[state, signOut, refresh, load],
	);

	return <ToastProvider>{render()}</ToastProvider>;

	/** The link holds a secret, so the address bar and the history do not keep it. */
	function forgetInviteLink() {
		window.history.replaceState(null, "", "/");
	}

	function leaveInvite() {
		forgetInviteLink();
		setInvite(false);
	}

	function render() {
		if (invite) {
			return (
				<InvitePage
					signedInAs={state.status === "signed-in" ? state.whoami.principal.address : null}
					onSignedIn={() => {
						// The cookie now names the person of the link. A person who was signed in before must not stay in the
						// app: nobody is signed in here until the newest load gives the new identity. A load from before can
						// still wait for its answer, so it is no longer the newest one.
						loadGeneration.current++;
						show({ status: "loading" });
						forgetInviteLink();
					}}
					onDone={() => {
						// Like the sign-in page, it skips the setup check.
						setInvite(false);
						void load(false);
					}}
					onLeave={leaveInvite}
				/>
			);
		}
		// A path without a page shows no setup page and no sign-in page. A scanner that looks for phishing then
		// finds a form for a password only on a path of the app. The Worker gives such a path the status 404.
		// A person who is signed in gets the "not found" page of the shell.
		if ((state.status === "setup" || state.status === "signed-out") && !isAppPath(window.location.pathname)) {
			return <NoPage />;
		}
		switch (state.status) {
			case "loading":
				return (
					<div className="boot" aria-live="polite">
						<span className="spinner" aria-hidden="true" />
						<span>Loading Asterra…</span>
					</div>
				);
			case "error":
				// A reload gets the current SPA. The old code of a tab from before a deploy cannot recover.
				return (
					<main className="boot">
						<h1 className="boot-title">Asterra is not available</h1>
						<p role="alert">{state.message}</p>
						<button type="button" className="button button-primary" onClick={() => window.location.reload()}>
							Try again
						</button>
						<NativeWorkspacesLink />
					</main>
				);
			case "setup":
				return (
					<SetupPage
						status={state.setup}
						onRecheck={load}
						onDone={() => void load(false)}
						onKeepAccounts={() => void load(false)}
					/>
				);
			case "signed-out": {
				const signIn = <SignInPage expired={state.expired} onSignedIn={() => void load(false)} />;
				// A session that ended, and a sign-out, show the sign-in page: that person has an account.
				if (publicRef === null || state.expired) return signIn;
				return (
					<Suspense fallback={null}>
						<PublicDocumentPage document={publicRef} fallback={signIn} onSignIn={() => setPublicRef(null)} />
					</Suspense>
				);
			}
			case "signed-in":
				// One tree for a start with no network and with the network, so the shell stays when the server answers.
				// The key stops a state of one person under a different person.
				return (
					<SessionContext.Provider value={session}>
						<Shell key={state.whoami.principal.id} />
					</SessionContext.Provider>
				);
		}
	}
}

/** The page of a path without a page, for a visitor who is not signed in. The link opens the app at `/`. */
function NoPage() {
	useEffect(() => {
		setPageTitle("Not found – Asterra");
	}, []);
	return (
		<main className="boot">
			<h1 className="boot-title">Page not found</h1>
			<p>This address does not match a page in Asterra.</p>
			<a href="/">Go to Asterra</a>
		</main>
	);
}

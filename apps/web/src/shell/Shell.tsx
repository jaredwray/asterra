import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { useSession } from "../features/auth/session.tsx";
import { useFeedbackStatus } from "../features/feedback/useFeedbackStatus.ts";
import { useMailboxes, useMailSettings } from "../features/mail/data.ts";
import { MailApp } from "../features/mail/MailApp.tsx";
import { hasOverview, mailHomePath } from "../features/mail/overview.ts";
import { Icon } from "../lib/icons.tsx";
import { useKeyboardViewport } from "../lib/keyboardViewport.ts";
import { lazyPage } from "../lib/lazyPage.tsx";
import { useNotificationCountsFeed } from "../lib/notificationCounts.ts";
import { setPageTitle } from "../lib/pageTitle.ts";
import { Link, navigate, useLocation } from "../lib/router.tsx";
import { homePath, servicesOf, useHome } from "../lib/services.ts";
import { useCalendarReminders } from "../lib/useCalendarReminders.ts";
import { useChatNotifications } from "../lib/useChatNotifications.ts";
import { useNativeNotifications } from "../lib/useNativeNotifications.ts";
import { useOnChange } from "../lib/useOnChange.ts";
import { usePrincipalActivity } from "../lib/usePrincipalActivity.ts";
import { useWorkspaceRail } from "../lib/useWorkspaceRail.ts";
import { useConnectionDown } from "../offline/connection.ts";
import { OfflineBanner } from "../offline/OfflineBanner.tsx";
import { useOfflineStatus } from "../offline/status.ts";
import { useOfflineMode } from "../offline/useOfflineMode.ts";
import { CALENDAR_PATH, calendarPath, INBOX_PATH, ownMailboxPath, parseRoute, settingsPath } from "../routes.ts";
import { NativeSocketBanner, useNativeSocketReplaced } from "./NativeSocketBanner.tsx";
import { NewVersionBanner } from "./NewVersionBanner.tsx";
import { NotAvailableOffline } from "./NotAvailableOffline.tsx";
import { MENU_BUTTON_ID, productOf, RAIL_ID, sidebarId } from "./nav.ts";
import { PageHeader } from "./PageHeader.tsx";
import { Rail } from "./Rail.tsx";
import { ServiceOff } from "./ServiceOff.tsx";
import { WorkspaceRail } from "./WorkspaceRail.tsx";

// The editors, Chat, Calendar, Meet, Drive, the profile page, Admin, Settings and the OAuth approval page are separate chunks. A person who
// uses only Mail does not load them.
const AdminPage = lazyPage(() => import("../features/admin/AdminPage.tsx").then((module) => module.AdminPage));
const SettingsPage = lazyPage(() =>
	import("../features/settings/SettingsPage.tsx").then((module) => module.SettingsPage),
);
const ChatApp = lazyPage(() => import("../features/chat/ChatApp.tsx").then((module) => module.ChatApp));
const CalendarApp = lazyPage(() => import("../features/calendar/CalendarApp.tsx").then((module) => module.CalendarApp));
const ActivityPage = lazyPage(() =>
	import("../features/notifications/ActivityPage.tsx").then((module) => module.ActivityPage),
);
const MeetHome = lazyPage(() => import("../features/meet/MeetHome.tsx").then((module) => module.MeetHome));
const ProfilePage = lazyPage(() => import("../features/people/ProfilePage.tsx").then((module) => module.ProfilePage));
const DriveApp = lazyPage(() => import("../features/drive/DriveApp.tsx").then((module) => module.DriveApp));
const ConnectPage = lazyPage(() => import("../features/connect/ConnectPage.tsx").then((module) => module.ConnectPage));
const DocPage = lazyPage(() => import("../features/docs/DocPage.tsx").then((module) => module.DocPage));
const SheetPage = lazyPage(() => import("../features/sheets/SheetPage.tsx").then((module) => module.SheetPage));
// The feedback dialog loads when a person opens it the first time. It shows no loading page.
const FeedbackWidget = lazy(() =>
	import("../features/feedback/FeedbackWidget.tsx").then((module) => ({ default: module.FeedbackWidget })),
);

/** The pages that show saved data at a start with no network (offline mode). */
const SAVED_PAGES: ReadonlySet<string> = new Set([
	"mail",
	"mail-overview",
	"chat",
	"calendar",
	"drive",
	"doc",
	"sheet",
]);

/** The signed-in app: the rail and the page for the current route. */
export function Shell() {
	const location = useLocation();
	const route = useMemo(() => parseRoute(location), [location]);
	const [navOpen, setNavOpen] = useState(false);
	// The shell keeps the list of mailboxes, so the switcher does not empty when the mailbox changes.
	const { whoami, offline } = useSession();
	const services = servicesOf(whoami);
	const mailOn = services.includes("mail");
	const { mailboxes, failed: mailboxesFailed, reload: reloadMailboxes } = useMailboxes(route.page, mailOn);
	// Only a person with more than one mailbox gets the overview of Mail. Each other person goes to the inbox, also
	// from `/mail`, and Back does not return to the overview.
	const noOverview = route.page === "mail-overview" && mailboxes !== null && !hasOverview(mailboxes);
	// The mail settings of the person, such as the default From of each mailbox. They stay when the mailbox changes.
	const { settings: mailSettings, set: setMailSettings, setLabelsOpen } = useMailSettings(mailOn);
	// The mailboxes that the person expanded or collapsed in the mail sidebar. The state stays when the mailbox changes.
	const [expandedMailboxes, setExpandedMailboxes] = useState<Readonly<Record<string, boolean>>>({});
	// The overview shows each mailbox, so its sidebar starts with each mailbox row collapsed. When the person
	// comes to the overview, the rows that they expanded before collapse. The change is in the render, so the
	// overview never shows an expanded row first.
	const onOverview = route.page === "mail-overview";
	const [wasOnOverview, setWasOnOverview] = useState(onOverview);
	if (onOverview !== wasOnOverview) {
		setWasOnOverview(onOverview);
		if (onOverview) setExpandedMailboxes({});
	}
	// After the upgrade to passwords, a person in an old session has no password. Without one, they cannot
	// sign in again after the session ends. The Security section of Settings shows the same notice in the Password card.
	useChatNotifications(whoami.principal.id, services.includes("chat"));
	useCalendarReminders();
	useNativeNotifications(whoami.principal.id);
	// In the Asterra app with 2 or more workspaces: the workspace rail at the left of the product rail.
	const workspaceRail = useWorkspaceRail();
	usePrincipalActivity();
	useNotificationCountsFeed();
	// On an iPhone, the shell stays above the on-screen keyboard.
	useKeyboardViewport();
	// Feedback is off by default. The rail shows its button only when an admin turned it on.
	const feedback = useFeedbackStatus();
	const [feedbackOpen, setFeedbackOpen] = useState(false);
	const [feedbackLoaded, setFeedbackLoaded] = useState(false);
	const canSendFeedback = feedback?.can_submit === true;
	const needsPassword =
		whoami.sign_in?.password_set === false && !(route.page === "settings" && route.section === "security");
	// Offline mode of the Asterra app: the setting, the service worker and the version rules.
	const versionNotice = useOfflineMode();
	// The server does not answer: at a start with no network, or later while offline mode is on.
	const connectionDown = useConnectionDown();
	const offlineStatus = useOfflineStatus();
	const offlineBanner = !needsPassword && (offline !== undefined || (connectionDown && offlineStatus?.on === true));
	// The page has one banner row. The password notice comes first, then the offline banner, then the notice of a
	// new version.
	const newVersion = versionNotice && !needsPassword && !offlineBanner;
	const socketReplaced = useNativeSocketReplaced() && !needsPassword && !offlineBanner && !newVersion;

	// The product of the page when an admin turned it off.
	const product = productOf(route);
	const productOff = product !== null && !services.includes(product) ? product : null;

	// The sidebar of the page, or null. At 900px and below, the menu button opens it with the rail.
	const navId = productOff === null ? sidebarId(route) : null;

	useOnChange(location, () => setNavOpen(false));

	// Escape closes the navigation drawer on each page. The shell owns this key for the drawer, not the sidebars.
	useEffect(() => {
		if (!navOpen) return;
		function onKeyDown(event: KeyboardEvent) {
			if (event.key === "Escape") setNavOpen(false);
		}
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [navOpen]);

	// Above 900px the page has no drawer. A phone that turns on its side can go above 900px: the drawer then closes.
	useEffect(() => {
		const drawerLayout = matchMedia("(max-width: 900px)");
		const close = () => setNavOpen(false);
		drawerLayout.addEventListener("change", close);
		return () => drawerLayout.removeEventListener("change", close);
	}, []);

	// The own id of the person in an agent mailbox path is the own mailbox: go to its normal path.
	const ownPath = ownMailboxPath(route, whoami.principal.id);

	// The own id of the person in a calendar path is the own calendar: go to its normal path. The page shows the
	// own calendar at once, with the change feed, **Sharing** and the reminders.
	const ownCalendar = route.page === "calendar" && route.calendarId === whoami.principal.id;

	// `/` goes to the first page that is on.
	const redirectTo = route.page !== "redirect" ? null : route.to === INBOX_PATH ? homePath(services) : route.to;

	useEffect(() => {
		if (redirectTo !== null) navigate(redirectTo, { replace: true });
		else if (productOff !== null) return;
		else if (noOverview) navigate(INBOX_PATH, { replace: true });
		else if (ownPath) navigate(ownPath, { replace: true });
		else if (route.page === "calendar" && ownCalendar)
			navigate(route.date ? calendarPath(route.view, route.date) : CALENDAR_PATH, { replace: true });
	}, [route, redirectTo, productOff, ownPath, ownCalendar, noOverview]);

	return (
		<div
			className={[
				"app",
				needsPassword || offlineBanner || newVersion || socketReplaced ? "app-with-banner" : "",
				workspaceRail ? "app-has-workspaces" : "",
			]
				.filter(Boolean)
				.join(" ")}
		>
			<a className="skip-link" href="#main">
				Skip to content
			</a>
			{/* The menu button shows at 900px and below. It opens the rail and the sidebar of the page as a drawer. */}
			<button
				id={MENU_BUTTON_ID}
				type="button"
				className="icon-button menu-button"
				aria-label="Main menu"
				aria-expanded={navOpen}
				aria-controls={navId ?? RAIL_ID}
				onClick={() => setNavOpen((open) => !open)}
			>
				<Icon name="menu" />
			</button>
			{workspaceRail && (
				<WorkspaceRail
					entries={workspaceRail.entries}
					ownHost={window.location.hostname}
					onSwitch={workspaceRail.switchTo}
					onAdd={workspaceRail.showAll}
				/>
			)}
			<Rail
				route={route}
				mailHome={mailHomePath(mailboxes)}
				open={navOpen}
				hasSidebar={navId !== null}
				onFeedback={
					canSendFeedback
						? () => {
								setNavOpen(false);
								setFeedbackLoaded(true);
								setFeedbackOpen(true);
							}
						: undefined
				}
			/>
			{needsPassword && (
				<p className="app-banner" role="status">
					You have no password yet. Set one now: after this session ends, you sign in with your address and a password.{" "}
					<Link to={settingsPath("security")}>Set a password</Link>
				</p>
			)}
			{offlineBanner && <OfflineBanner syncedAt={offline?.syncedAt ?? offlineStatus?.syncedAt ?? null} />}
			{newVersion && <NewVersionBanner />}
			{socketReplaced && <NativeSocketBanner />}
			{page()}
			{canSendFeedback && feedbackLoaded && feedback && (
				<Suspense fallback={null}>
					<FeedbackWidget status={feedback} route={route} open={feedbackOpen} onOpenChange={setFeedbackOpen} />
				</Suspense>
			)}
			{/* A page with a sidebar has the backdrop of its sidebar. */}
			{navOpen && navId === null && (
				<button
					type="button"
					className="nav-backdrop"
					aria-label="Close the menu"
					tabIndex={-1}
					onClick={() => setNavOpen(false)}
				/>
			)}
		</div>
	);

	function page() {
		if (productOff !== null) return <ServiceOff service={productOff} />;
		// A start with no network shows only the pages that offline mode saves.
		if (offline && !SAVED_PAGES.has(route.page)) return <NotAvailableOffline onRetry={offline.retry} />;
		switch (route.page) {
			case "mail":
			case "mail-settings":
			case "mail-screener":
			case "mail-approvals":
			case "mail-overview": {
				// The effect above replaces the path. Until then, nothing shows.
				if (ownPath || noOverview) return null;
				// The approvals view and the overview are in the mail app of the own mailbox.
				const mailboxId = route.page === "mail-approvals" || route.page === "mail-overview" ? null : route.mailboxId;
				// The key gives each mailbox its own mail app, so the data of one never shows in a different one. The
				// settings view and the Screener view of a mailbox have the same key, so its labels and its poll stay.
				return (
					<MailApp
						key={mailboxId ?? "own"}
						route={
							route.page === "mail"
								? route
								: route.page === "mail-screener"
									? { mailboxId, view: null, threadId: null, screener: route.tab }
									: route.page === "mail-approvals"
										? { mailboxId, view: null, threadId: null, approvals: { tab: route.tab, draftId: route.draftId } }
										: route.page === "mail-overview"
											? { mailboxId, view: null, threadId: null, overview: true }
											: { mailboxId, view: null, threadId: null }
						}
						mailboxes={mailboxes}
						mailboxesFailed={mailboxesFailed}
						onReloadMailboxes={reloadMailboxes}
						onMailboxesChanged={reloadMailboxes}
						mailSettings={mailSettings}
						onMailSettingsSaved={setMailSettings}
						onSetLabelsOpen={setLabelsOpen}
						expandedMailboxes={expandedMailboxes}
						onSetExpanded={(key, expanded) =>
							setExpandedMailboxes(({ [key]: _previous, ...others }) =>
								expanded === null ? others : { ...others, [key]: expanded },
							)
						}
						navOpen={navOpen}
						onCloseNav={() => setNavOpen(false)}
					/>
				);
			}
			case "drive":
				return <DriveApp view={route.view} navOpen={navOpen} onCloseNav={() => setNavOpen(false)} />;
			case "doc":
				// The key gives each doc its own editor, so the text of one never shows in a different one.
				return <DocPage key={route.itemId} spaceId={route.spaceId} itemId={route.itemId} threadId={route.threadId} />;
			case "sheet":
				return <SheetPage key={route.itemId} spaceId={route.spaceId} itemId={route.itemId} threadId={route.threadId} />;
			case "chat":
				return (
					<ChatApp
						roomId={route.roomId}
						messageSeq={route.seq}
						replySeq={route.replySeq ?? null}
						threads={route.threads === true}
						view={route.view ?? null}
						search={route.search ?? null}
						navOpen={navOpen}
						onCloseNav={() => setNavOpen(false)}
					/>
				);
			case "calendar": {
				// A different calendar gets a new page, so no dialog or event of one calendar stays on the other.
				const calendarId = ownCalendar ? null : route.calendarId;
				return <CalendarApp key={calendarId ?? "own"} view={route.view} date={route.date} calendarId={calendarId} />;
			}
			case "meet":
				return <MeetHome />;
			case "activity":
				return <ActivityPage filter={route.filter} />;
			case "profile":
				// The key gives each principal its own page, so the data of one never shows on a different one.
				return <ProfilePage key={route.principalId} principalId={route.principalId} />;
			case "admin":
				return (
					<AdminPage
						section={route.section}
						memberId={route.memberId ?? null}
						navOpen={navOpen}
						onCloseNav={() => setNavOpen(false)}
					/>
				);
			case "connect":
				return <ConnectPage key={route.requestId} requestId={route.requestId} />;
			case "settings":
				return <SettingsPage section={route.section} navOpen={navOpen} onCloseNav={() => setNavOpen(false)} />;
			case "redirect":
				return null;
			case "not-found":
				return <NotFound />;
		}
	}
}

function NotFound() {
	const home = useHome();
	useEffect(() => {
		setPageTitle("Not found – Asterra");
	}, []);
	return (
		<main id="main" className="page-main" tabIndex={-1}>
			<PageHeader title="Page not found" />
			<div className="page">
				<p>This address does not match a page in Asterra.</p>
				<p>
					<Link to={home.path}>{home.label}</Link>
				</p>
			</div>
		</main>
	);
}

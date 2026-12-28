import { useEffect, useRef } from "react";
import { useAdminAccess } from "../features/admin/access.ts";
import { useSession } from "../features/auth/session.tsx";
import { badgeLabel, unreadText } from "../features/notifications/notifications.ts";
import { Icon, type IconName } from "../lib/icons.tsx";
import { useNotificationCounts } from "../lib/notificationCounts.ts";
import { Link } from "../lib/router.tsx";
import { servicesOf, useHome } from "../lib/services.ts";
import { ASTERRA_VERSION } from "../lib/version.ts";
import { ACTIVITY_PATH, CALENDAR_PATH, CHAT_PATH, DRIVE_PATH, INBOX_PATH, MEET_PATH, type Route } from "../routes.ts";
import { AccountMenu } from "./AccountMenu.tsx";
import { BrandMark } from "./BrandMark.tsx";
import { MENU_BUTTON_ID, type Product, productOf, RAIL_ID } from "./nav.ts";

// Slides gets an entry here when it exists. The home of Mail comes from the shell (`mailHome`).
const PRODUCTS: readonly { product: Product; name: string; icon: IconName; home: string | null }[] = [
	{ product: "mail", name: "Mail", icon: "mail", home: null },
	{ product: "chat", name: "Chat", icon: "chat", home: CHAT_PATH },
	{ product: "calendar", name: "Calendar", icon: "calendar", home: CALENDAR_PATH },
	{ product: "meet", name: "Meet", icon: "video", home: MEET_PATH },
	{ product: "drive", name: "Drive", icon: "drive", home: DRIVE_PATH },
];

interface RailProps {
	route: Route;
	/**
	 * The path of the Mail link: the overview for a person with more than one mailbox, else the inbox
	 * (`mailHomePath`).
	 */
	mailHome: string;
	/** True while the navigation drawer is open, at 900px and below. */
	open: boolean;
	/** True when the page has a sidebar. The sidebar then gets the focus when the drawer opens. */
	hasSidebar: boolean;
	/** Opens the feedback dialog. Unset when feedback is off: the rail then has no Feedback button. */
	onFeedback?: (() => void) | undefined;
}

/**
 * The rail at the left of each page: the mark of Asterra, the products that are on, Activity with its unread count, Admin, Feedback
 * (when an admin turned it on), Settings and the account button. At 900px and below it is part of the drawer that the
 * menu button opens.
 */
export function Rail({ route, mailHome, open, hasSidebar, onFeedback }: RailProps) {
	const { whoami } = useSession();
	const showAdmin = useAdminAccess(whoami.principal);
	const product = productOf(route);
	const services = servicesOf(whoami);
	const home = useHome();
	const unread = useNotificationCounts()?.unread ?? 0;
	const navRef = useRef<HTMLElement>(null);
	const wasOpen = useRef(open);

	// The drawer: on a page with no sidebar, the focus goes to the first link of the rail when the
	// drawer opens. When it closes, the focus goes back to the menu button, if the focus was in the rail.
	useEffect(() => {
		const nav = navRef.current;
		if (!nav || open === wasOpen.current) return;
		wasOpen.current = open;
		if (open) {
			if (!hasSidebar) nav.querySelector<HTMLElement>("a[href]")?.focus();
		} else if (nav.contains(document.activeElement) || (!hasSidebar && document.activeElement === document.body)) {
			document.getElementById(MENU_BUTTON_ID)?.focus();
		}
	}, [open, hasSidebar]);

	return (
		<nav id={RAIL_ID} ref={navRef} className={open ? "rail rail-open" : "rail"} aria-label="Products">
			<Link
				to={home.path}
				className="rail-brand"
				aria-label={home.path === INBOX_PATH ? "Asterra, go to the inbox" : "Asterra, go to the first page"}
				title={`Asterra - ${ASTERRA_VERSION}`}
			>
				<BrandMark />
			</Link>
			{PRODUCTS.filter((entry) => services.includes(entry.product)).map((entry) => (
				<Link
					key={entry.product}
					to={entry.home ?? mailHome}
					className="rail-link"
					aria-current={entry.product === product ? "true" : undefined}
				>
					<Icon name={entry.icon} size={22} />
					<span>{entry.name}</span>
				</Link>
			))}
			<Link
				to={ACTIVITY_PATH}
				className="rail-link"
				aria-current={route.page === "activity" ? "page" : undefined}
				title={unread > 0 ? unreadText(unread) : undefined}
			>
				<Icon name="bell" size={22} />
				<span>Activity</span>
				{unread > 0 && (
					<span className="rail-badge">
						<span aria-hidden="true">{badgeLabel(unread)}</span>
						<span className="visually-hidden">, {unreadText(unread)}</span>
					</span>
				)}
			</Link>
			{showAdmin && (
				<>
					<hr className="rail-rule" />
					<Link to="/admin" className="rail-link" aria-current={route.page === "admin" ? "page" : undefined}>
						<Icon name="shield" size={22} />
						<span>Admin</span>
					</Link>
				</>
			)}
			<span className="rail-spacer" />
			{onFeedback && (
				<button
					type="button"
					className="rail-link rail-button"
					onClick={onFeedback}
					title="Report a bug or send an idea"
				>
					<Icon name="feedback" size={22} />
					<span>Feedback</span>
				</button>
			)}
			<Link to="/settings" className="rail-link" aria-current={route.page === "settings" ? "page" : undefined}>
				<Icon name="settings" size={22} />
				<span>Settings</span>
			</Link>
			<AccountMenu />
		</nav>
	);
}

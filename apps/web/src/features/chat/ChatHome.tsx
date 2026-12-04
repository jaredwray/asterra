import type {
	ChatDraft,
	ChatFollowedThread,
	ChatMessage,
	ChatRoom,
	ChatScheduledMessage,
	Notification,
} from "@asterra/contracts";
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { fullDate, initials, plural } from "../../lib/format.ts";
import { Icon, type IconName } from "../../lib/icons.tsx";
import { setNotificationCounts } from "../../lib/notificationCounts.ts";
import { onPrincipalEvent } from "../../lib/principalSocket.ts";
import { Link } from "../../lib/router.tsx";
import { chatDraftsPath, chatPath, chatThreadsPath, notificationsPath } from "../../routes.ts";
import { PageHeader } from "../../shell/PageHeader.tsx";
import { useSession } from "../auth/session.tsx";
import { describe, targetOf } from "../notifications/notifications.ts";
import { CustomEmojiProvider, EmojiGlyph } from "./customEmoji.tsx";
import { openDraft } from "./DraftsView.tsx";
import type { RoomsState } from "./data.ts";
import {
	firstName,
	greeting,
	HOME_ACTIVITY,
	HOME_DRAFTS,
	type HomeActivity,
	homeActivity,
	homeRooms,
	homeThreads,
	repliers,
	shownRooms,
	snippet,
	snippetAuthor,
	summaryLine,
	threadKey,
	threadTarget,
	unreadText,
	whenLabel,
} from "./home.ts";
import { roomTitle } from "./model.ts";
import { Presence } from "./Presence.tsx";
import { readThreads } from "./ThreadsView.tsx";

export interface ChatHomeProps {
	rooms: RoomsState & { refresh: () => Promise<void> };
	/** Goes up when the followed threads change. The threads of the page load again. */
	threadsTick: number;
	/** The followed threads with new replies, as the sidebar counts them. */
	unreadThreads: number;
	onNewRoom: () => void;
	onNewDm: () => void;
	onBrowse: () => void;
	onQuickSwitch: () => void;
	/** Opens a room with the thread of one of its messages. For a thread whose link is not known yet. */
	onOpenThread: (roomId: string, parentId: string) => void;
}

/** A part of the page that loads by itself. `error` is the reason of a load that failed. */
type Loaded<T> = { status: "loading" } | { status: "ready"; value: T } | { status: "error"; error: string };

/**
 * The home page of Chat: the page without an open room. It shows what waits for the person, and each row
 * opens its room, its direct message or its thread.
 *
 * - The threads that the person follows, with new replies first (`chat.list_threads`, `chat.list_replies`).
 * - The rooms and the direct messages with new messages, then the ones that the person read, each with the
 *   start of its newest message (the room list of the sidebar, `chat.list_messages`).
 * - The newest mentions and reactions (`notifications.list`), and the drafts (`chat.list_drafts`).
 *
 * A person in no room gets the three ways to start. The page calls only operations of the contracts.
 */
export function ChatHome({
	rooms,
	threadsTick,
	unreadThreads,
	onNewRoom,
	onNewDm,
	onBrowse,
	onQuickSwitch,
	onOpenThread,
}: ChatHomeProps) {
	const principal = useSession().whoami.principal;
	const lists = useMemo(() => homeRooms(rooms.rooms), [rooms.rooms]);
	const titleId = useId();
	const now = useClock();
	const fresh = rooms.status === "ready" && lists.joined === 0;

	return (
		<>
			<PageHeader title="Chat" icon="chat" />
			<div className="chat-home">
				<div className={fresh ? "chat-home-inner chat-home-fresh" : "chat-home-inner"}>
					<header className="chat-home-hero">
						<h2 className="chat-home-title" id={titleId}>
							{fresh ? welcome(principal.display_name) : greeting(principal.display_name, now)}
						</h2>
						<p className="chat-home-summary">
							{rooms.status === "loading"
								? " "
								: rooms.status === "error"
									? "Your conversations did not load."
									: fresh
										? "A room is a place for a team or a topic. A direct message is a talk with one person or a small group."
										: summaryLine({
												unreadRooms: lists.unread.length,
												unreadThreads,
											})}
						</p>
						{!fresh && (
							<div className="chat-home-actions">
								<JumpButton onClick={onQuickSwitch} />
								<button type="button" className="button button-ghost" onClick={onNewRoom}>
									<Icon name="plus" size={16} />
									New room
								</button>
								<button type="button" className="button button-ghost" onClick={onNewDm}>
									<Icon name="user" size={16} />
									New direct message
								</button>
								<button type="button" className="button button-ghost" onClick={onBrowse}>
									<Icon name="hash" size={16} />
									Find a public room
								</button>
							</div>
						)}
					</header>
					{rooms.status === "loading" && (
						<div className="chat-home-grid" aria-busy="true">
							<p className="visually-hidden" role="status">
								Loading your conversations…
							</p>
							<div className="chat-home-primary">
								<SkeletonCards count={2} />
							</div>
							<div className="chat-home-side">
								<SkeletonRows count={5} />
							</div>
						</div>
					)}
					{rooms.status === "error" && (
						<div className="chat-home-problem" role="alert">
							<p>{rooms.error}</p>
							<button type="button" className="button" onClick={() => void rooms.refresh()}>
								Try again
							</button>
						</div>
					)}
					{fresh && (
						<Welcome onBrowse={onBrowse} onNewDm={onNewDm} onNewRoom={onNewRoom} onQuickSwitch={onQuickSwitch} />
					)}
					{rooms.status === "ready" && !fresh && (
						<div className="chat-home-grid">
							<div className="chat-home-primary">
								<HomeThreads tick={threadsTick} ownId={principal.id} now={now} onOpenThread={onOpenThread} />
							</div>
							<div className="chat-home-side">
								<HomeRoomLists lists={lists} ownId={principal.id} now={now} />
							</div>
							<div className="chat-home-secondary">
								<HomeActivityList now={now} />
								<HomeDrafts rooms={rooms.rooms} ownId={principal.id} now={now} onOpenThread={onOpenThread} />
							</div>
						</div>
					)}
				</div>
			</div>
		</>
	);
}

/** The title of the page of a person in no room. */
function welcome(displayName: string): string {
	const name = firstName(displayName);
	return name ? `Welcome to Chat, ${name}` : "Welcome to Chat";
}

/** The time of the device. It changes each minute, so the greeting and the times of the rows stay correct. */
function useClock(): Date {
	const [now, setNow] = useState(() => new Date());
	useEffect(() => {
		const timer = window.setInterval(() => setNow(new Date()), 60_000);
		return () => window.clearInterval(timer);
	}, []);
	return now;
}

/** The button that opens the quick switcher. It looks like a search field. */
function JumpButton({ onClick }: { onClick: () => void }) {
	return (
		<button type="button" className="chat-home-jump" onClick={onClick}>
			<Icon name="search" size={16} />
			<span className="chat-home-jump-text">
				Jump to…<span className="chat-home-jump-hint"> a room or a person</span>
			</span>
			<kbd className="chat-home-key">⌘K</kbd>
		</button>
	);
}

/** The page of a person in no room: the three ways to start, and the quick switcher. */
function Welcome({
	onBrowse,
	onNewDm,
	onNewRoom,
	onQuickSwitch,
}: {
	onBrowse: () => void;
	onNewDm: () => void;
	onNewRoom: () => void;
	onQuickSwitch: () => void;
}) {
	return (
		<>
			<ul className="chat-home-starts" aria-label="Ways to start">
				<StartCard
					icon="hash"
					title="Find a public room"
					text="Join a room that your organization has. Each member can read and write there."
					onClick={onBrowse}
					primary
				/>
				<StartCard
					icon="user"
					title="New direct message"
					text="Write to one person or one agent, or to a small group."
					onClick={onNewDm}
				/>
				<StartCard
					icon="plus"
					title="New room"
					text="Start a room for a team or a topic, and add its members."
					onClick={onNewRoom}
				/>
			</ul>
			<div className="chat-home-actions chat-home-actions-fresh">
				<JumpButton onClick={onQuickSwitch} />
			</div>
			<p className="chat-home-tip">
				After you join a room, this page shows your new messages, your threads and your mentions.
			</p>
		</>
	);
}

/** One way to start. The button has the title as its name, and the text as its description. */
function StartCard({
	icon,
	title,
	text,
	onClick,
	primary = false,
}: {
	icon: IconName;
	title: string;
	text: string;
	onClick: () => void;
	primary?: boolean;
}) {
	const textId = useId();
	return (
		<li className={primary ? "chat-home-start chat-home-start-primary" : "chat-home-start"}>
			<span className="chat-home-start-icon" aria-hidden="true">
				<Icon name={icon} size={18} />
			</span>
			<button type="button" className="chat-home-start-button" aria-describedby={textId} onClick={onClick}>
				{title}
			</button>
			<p className="chat-home-start-text" id={textId}>
				{text}
			</p>
			<span className="chat-home-start-arrow" aria-hidden="true">
				<Icon name="chevronRight" size={16} />
			</span>
		</li>
	);
}

/** The heading of a part of the page, with a link to the full view at the right. */
function SectionHead({ id, title, children }: { id: string; title: string; children?: ReactNode }) {
	return (
		<div className="chat-home-head">
			<h2 className="chat-home-heading" id={id}>
				{title}
			</h2>
			{children}
		</div>
	);
}

/** The count of new messages or new replies of a row. */
function Count({ count, mention = false, text }: { count: number; mention?: boolean; text: string }) {
	return (
		<span className={mention ? "chat-nav-count chat-nav-mention" : "chat-nav-count"}>
			<span aria-hidden="true">
				{mention ? "@" : ""}
				{count > 99 ? "99+" : count}
			</span>
			<span className="visually-hidden">{text}</span>
		</span>
	);
}

function SkeletonCards({ count }: { count: number }) {
	return (
		<div className="chat-home-skeleton" aria-hidden="true">
			<span className="chat-home-bone chat-home-bone-heading" />
			{Array.from({ length: count }, (_, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are the same and never change order.
				<span key={index} className="chat-home-bone chat-home-bone-card" />
			))}
		</div>
	);
}

function SkeletonRows({ count }: { count: number }) {
	return (
		<div className="chat-home-skeleton" aria-hidden="true">
			<span className="chat-home-bone chat-home-bone-heading" />
			{Array.from({ length: count }, (_, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: the placeholders are the same and never change order.
				<span key={index} className="chat-home-bone chat-home-bone-row" />
			))}
		</div>
	);
}

/** The icon of a room, or the initials of the other member of a direct message. */
function RoomMark({ room }: { room: Pick<ChatRoom, "kind" | "name" | "peer" | "peers"> }) {
	if (room.kind === "dm") {
		return (
			<span className="avatar avatar-small chat-home-mark" aria-hidden="true">
				{initials(roomTitle(room))}
			</span>
		);
	}
	return (
		<span className="chat-home-mark chat-home-mark-room" aria-hidden="true">
			<Icon name={room.kind === "group_dm" ? "team" : room.kind === "private" ? "lock" : "hash"} size={16} />
		</span>
	);
}

// --- Threads ------------------------------------------------------------------------------------

/** The threads that the page reads: more than it shows, so a thread with new replies is not behind a read one. */
const THREADS_READ = 30;

/**
 * The threads that the person follows, with new replies first. Each `chat.threads` event and each read of the
 * room list (`tick`) reads them again. A list that shows stays when a later read fails.
 */
function HomeThreads({
	tick,
	ownId,
	now,
	onOpenThread,
}: {
	tick: number;
	ownId: string;
	now: Date;
	onOpenThread: (roomId: string, parentId: string) => void;
}) {
	const [state, setState] = useState<Loaded<{ threads: ChatFollowedThread[]; hasNextPage: boolean }>>({
		status: "loading",
	});
	const [retries, setRetries] = useState(0);
	const reads = useRef(0);
	const headingId = useId();

	useEffect(() => {
		void tick;
		void retries;
		const read = ++reads.current;
		readThreads({ limit: THREADS_READ })
			.then((page) => {
				if (read !== reads.current) return;
				setState({ status: "ready", value: { threads: page.threads, hasNextPage: page.next_cursor !== null } });
			})
			.catch((error: unknown) => {
				if (read !== reads.current) return;
				setState((current) => (current.status === "ready" ? current : { status: "error", error: errorMessage(error) }));
			});
	}, [tick, retries]);

	const picked = useMemo(
		() => (state.status === "ready" ? homeThreads(state.value.threads, state.value.hasNextPage) : null),
		[state],
	);
	const unread = picked?.shown.filter((thread) => thread.unread_count > 0).length ?? 0;

	return (
		<section className="chat-home-section" aria-labelledby={headingId}>
			<SectionHead id={headingId} title="Threads">
				{picked && picked.shown.length > 0 && (
					<Link to={chatThreadsPath()} className="chat-home-all">
						All threads
						<Icon name="chevronRight" size={14} />
					</Link>
				)}
			</SectionHead>
			{state.status === "loading" && (
				<div className="chat-home-skeleton" aria-hidden="true">
					<span className="chat-home-bone chat-home-bone-card" />
					<span className="chat-home-bone chat-home-bone-card" />
				</div>
			)}
			{state.status === "error" && (
				<div className="chat-home-note" role="alert">
					<p>Your threads did not load. {state.error}</p>
					<button
						type="button"
						className="button button-small"
						onClick={() => {
							setState({ status: "loading" });
							setRetries((count) => count + 1);
						}}
					>
						Try again
					</button>
				</div>
			)}
			{picked && picked.shown.length === 0 && (
				<div className="chat-home-note">
					<span className="chat-home-note-icon" aria-hidden="true">
						<Icon name="chat" size={18} />
					</span>
					<p>
						<strong>No threads yet.</strong> A thread that you start, reply to, follow or get a mention in shows here.
					</p>
				</div>
			)}
			{picked && picked.shown.length > 0 && (
				<>
					{unread === 0 && <p className="chat-home-quiet">No new replies. These are your newest threads.</p>}
					<ul className="chat-home-threads" aria-label="Threads that you follow">
						{picked.shown.map((thread) => (
							<li key={threadKey(thread)}>
								<HomeThreadCard thread={thread} ownId={ownId} now={now} onOpenThread={onOpenThread} />
							</li>
						))}
					</ul>
				</>
			)}
		</section>
	);
}

/**
 * One thread: its room, the start of its first message, who replied last with the start of the newest reply,
 * and the new replies. The first message and the newest replies come from `chat.list_replies`, again after each
 * change of the room.
 *
 * The card is a link to a reply of the thread (`/chat/<room>/<seq>/<reply seq>`), so the room opens the thread
 * at once, and Back returns to this page. Until the read ends, the link is the room, and a click opens the
 * thread by the id of its first message.
 */
function HomeThreadCard({
	thread,
	ownId,
	now,
	onOpenThread,
}: {
	thread: ChatFollowedThread;
	ownId: string;
	now: Date;
	onOpenThread: (roomId: string, parentId: string) => void;
}) {
	const [read, setRead] = useState<{ parent: ChatMessage; replies: ChatMessage[]; lastReadSeq: number } | null>(null);
	const roomId = thread.room.id;
	const messageId = thread.message_id;
	const lastReplyAt = thread.last_reply_at;
	const roomVersion = thread.room.version;
	useEffect(() => {
		void lastReplyAt;
		void roomVersion;
		let stopped = false;
		api
			.call("chat.list_replies", { room_id: roomId, message_id: messageId, newest: "true", limit: 3 })
			.then((page) => {
				if (!stopped) setRead({ parent: page.parent, replies: page.replies, lastReadSeq: page.follow.last_read_seq });
			})
			// The card shows the room and the time without the messages. The next change of the room reads again.
			.catch(() => {});
		return () => {
			stopped = true;
		};
	}, [roomId, messageId, lastReplyAt, roomVersion]);

	const title = roomTitle(thread.room);
	const unread = thread.unread_count;
	const replySeq = read ? threadTarget(read.replies, read.lastReadSeq) : null;
	const newest = read ? [...read.replies].reverse().find((reply) => !reply.deleted) : undefined;
	const authors = read?.parent.thread?.authors ?? [];
	const replies = read?.parent.thread?.reply_count ?? 0;
	return (
		<Link
			to={read && replySeq !== null ? chatPath(roomId, read.parent.seq, replySeq) : chatPath(roomId)}
			className={unread > 0 ? "chat-home-thread chat-home-thread-unread" : "chat-home-thread"}
			onClick={(event) => {
				if (read && replySeq !== null) return;
				// A click with a modifier key opens the room in a new tab: the link stays as it is.
				if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
				event.preventDefault();
				onOpenThread(roomId, messageId);
			}}
		>
			<span className="chat-home-thread-head">
				<span className="chat-home-thread-room">
					<Icon
						name={
							thread.room.kind === "private"
								? "lock"
								: thread.room.kind === "dm"
									? "user"
									: thread.room.kind === "group_dm"
										? "team"
										: "hash"
						}
						size={14}
					/>
					<span className="visually-hidden">Thread in </span>
					<span className="chat-home-thread-room-name">{title}</span>
				</span>
				<time className="chat-home-time" dateTime={lastReplyAt} title={fullDate(lastReplyAt)}>
					{whenLabel(lastReplyAt, now)}
				</time>
				{unread > 0 && <Count count={unread} text={unread === 1 ? "1 new reply" : `${unread} new replies`} />}
			</span>
			<span className="chat-home-thread-text">
				{read === null ? (
					" "
				) : read.parent.deleted ? (
					<em>{snippet(read.parent)}</em>
				) : (
					<>
						<strong>{read.parent.author.principal_id === ownId ? "You" : read.parent.author.display_name}</strong>{" "}
						{snippet(read.parent)}
					</>
				)}
			</span>
			<span className="chat-home-thread-reply">
				{authors.length > 0 ? (
					<span className="chat-home-faces" title={repliers(authors, ownId)}>
						{authors.map((author) => (
							<span key={author.principal_id} className="avatar avatar-small chat-home-face" aria-hidden="true">
								{initials(author.display_name)}
							</span>
						))}
						<span className="visually-hidden">{repliers(authors, ownId)}. </span>
					</span>
				) : (
					<Icon name="reply" size={14} />
				)}
				<span className="chat-home-thread-reply-text">
					{newest ? (
						<>
							<span className="chat-home-thread-repliers">
								{newest.author.principal_id === ownId ? "You" : firstName(newest.author.display_name)}:
							</span>{" "}
							{snippet(newest)}
						</>
					) : (
						"\u00a0"
					)}
				</span>
				{replies > 0 && <span className="chat-home-thread-count">{plural(replies, "reply", "replies")}</span>}
			</span>
		</Link>
	);
}

// --- Rooms and direct messages ------------------------------------------------------------------

/**
 * The newest message of each room of `rooms`, by the id of the room. A room gets a read when it shows the
 * first time, and again when its version changes. A room without a message, and a read that failed, have null.
 */
function useNewestMessages(rooms: readonly ChatRoom[]): ReadonlyMap<string, ChatMessage | null> {
	const [newest, setNewest] = useState<ReadonlyMap<string, ChatMessage | null>>(new Map());
	/** The version of each room at the start of its last read. */
	const versions = useRef(new Map<string, number>());
	useEffect(() => {
		for (const room of rooms) {
			if (versions.current.get(room.id) === room.version) continue;
			versions.current.set(room.id, room.version);
			const version = room.version;
			const store = (message: ChatMessage | null) => {
				// A newer read of the room started: its answer is the one that shows.
				if (versions.current.get(room.id) !== version) return;
				setNewest((current) => new Map(current).set(room.id, message));
			};
			if (room.last_seq === 0) {
				store(null);
				continue;
			}
			api
				.call("chat.list_messages", { room_id: room.id, limit: 1 })
				.then((page) => store(page.messages[page.messages.length - 1] ?? null))
				.catch(() => store(null));
		}
	}, [rooms]);
	return newest;
}

/** The rooms and the direct messages with new messages, then the ones that the person read. */
function HomeRoomLists({ lists, ownId, now }: { lists: ReturnType<typeof homeRooms>; ownId: string; now: Date }) {
	const [expanded, setExpanded] = useState(false);
	const shown = useMemo(() => shownRooms(lists, expanded), [lists, expanded]);
	const rows = useMemo(() => [...shown.unread, ...shown.recent], [shown]);
	const newest = useNewestMessages(rows);
	const unreadId = useId();
	const recentId = useId();
	return (
		<>
			<section className="chat-home-section" aria-labelledby={unreadId}>
				<SectionHead id={unreadId} title="Unread" />
				{shown.unread.length === 0 ? (
					<p className="chat-home-clear">
						<Icon name="check" size={16} />
						No unread messages.
					</p>
				) : (
					<ul className="chat-home-rooms" aria-label="Unread conversations">
						{shown.unread.map((room) => (
							<HomeRoomRow key={room.id} room={room} newest={newest.get(room.id)} ownId={ownId} now={now} />
						))}
					</ul>
				)}
				{shown.moreUnread > 0 && (
					<button type="button" className="button button-small chat-home-more" onClick={() => setExpanded(true)}>
						Show {shown.moreUnread} more
					</button>
				)}
			</section>
			{shown.recent.length > 0 && (
				<section className="chat-home-section" aria-labelledby={recentId}>
					<SectionHead id={recentId} title="Recent" />
					<ul className="chat-home-rooms" aria-label="Recent conversations">
						{shown.recent.map((room) => (
							<HomeRoomRow key={room.id} room={room} newest={newest.get(room.id)} ownId={ownId} now={now} />
						))}
					</ul>
				</section>
			)}
		</>
	);
}

/** One room or one direct message: its name, the time and the start of its newest message, and its new messages. */
function HomeRoomRow({
	room,
	newest,
	ownId,
	now,
}: {
	room: ChatRoom;
	/** The newest message, null for a room without one, and undefined until the read ends. */
	newest: ChatMessage | null | undefined;
	ownId: string;
	now: Date;
}) {
	const title = roomTitle(room);
	const author = newest ? snippetAuthor(newest, room, ownId) : null;
	return (
		<li>
			<Link to={chatPath(room.id)} className={room.unread ? "chat-home-room chat-home-room-unread" : "chat-home-room"}>
				<RoomMark room={room} />
				<span className="chat-home-room-main">
					<span className="chat-home-room-top">
						<span className="chat-home-room-name">{title}</span>
						{room.peer && <Presence id={room.peer.principal_id} agent={room.peer.kind === "agent"} compact />}
						{room.kind === "dm" && room.peer?.kind === "agent" && <span className="kind kind-agent">agent</span>}
						{room.last_message_at && (
							<time className="chat-home-time" dateTime={room.last_message_at} title={fullDate(room.last_message_at)}>
								{whenLabel(room.last_message_at, now)}
							</time>
						)}
					</span>
					<span className="chat-home-room-bottom">
						<span className="chat-home-room-text">
							{newest === undefined ? (
								" "
							) : newest === null ? (
								room.last_seq === 0 ? (
									"No messages yet"
								) : (
									room.topic || " "
								)
							) : (
								<>
									{author && <span className="chat-home-room-author">{author}: </span>}
									{snippet(newest)}
								</>
							)}
						</span>
						{room.unread && (
							<Count
								count={room.mention_count > 0 ? room.mention_count : room.unread_count}
								mention={room.mention_count > 0}
								text={unreadText(room)}
							/>
						)}
					</span>
				</span>
			</Link>
		</li>
	);
}

// --- Mentions and reactions ---------------------------------------------------------------------

/** The items of the feed that the page reads. Only some kinds show, so it reads more than it shows. */
const ACTIVITY_READ = 30;
/** The most pages of the feed that one read of the part asks for. */
const ACTIVITY_PAGES = 3;

/**
 * The newest mentions and reactions of the Chat filter of Notifications. A change of the feed, from this tab
 * or a different client, reads them again. The part does not show while it loads, when it has no item, and
 * when the read fails: the sidebar has the link to the feed.
 */
function HomeActivityList({ now }: { now: Date }) {
	const [items, setItems] = useState<Notification[]>([]);
	const reads = useRef(0);
	const headingId = useId();

	const load = useCallback(() => {
		const read = ++reads.current;
		void (async () => {
			// The part leaves out some kinds (replies, decisions). When a page has too few other items, the next
			// page can have them. At most ACTIVITY_PAGES pages, so a feed of replies costs a limited number of reads.
			const collected: Notification[] = [];
			let cursor: string | null = null;
			for (let part = 0; part < ACTIVITY_PAGES; part++) {
				const page: { items: Notification[]; next_cursor: string | null } = await api.call("notifications.list", {
					source: "chat",
					limit: ACTIVITY_READ,
					...(cursor === null ? {} : { cursor }),
				});
				if (read !== reads.current) return;
				collected.push(...page.items);
				cursor = page.next_cursor;
				if (cursor === null || homeActivity(collected).length >= HOME_ACTIVITY) break;
			}
			setItems(collected);
		})().catch(() => {});
	}, []);

	useEffect(() => {
		load();
		return onPrincipalEvent((event) => {
			if (event.type === "notifications.changed" || event.type === "hello") load();
		});
	}, [load]);

	const shown = useMemo(() => homeActivity(items), [items]);
	if (shown.length === 0) return null;

	function markRead(item: HomeActivity) {
		if (item.read_at !== null) return;
		// The page of the message opens also when the mark fails.
		api
			.call("notifications.mark_read", { notification_id: item.id })
			.then(setNotificationCounts)
			.catch(() => {});
	}

	return (
		<section className="chat-home-section" aria-labelledby={headingId}>
			<SectionHead id={headingId} title="Mentions and reactions">
				<Link to={notificationsPath("chat")} className="chat-home-all">
					All activity
					<Icon name="chevronRight" size={14} />
				</Link>
			</SectionHead>
			<CustomEmojiProvider>
				<ul className="chat-home-activity" aria-label="Mentions and reactions">
					{shown.map((item) => (
						<li key={item.id}>
							<Link
								to={targetOf(item) ?? chatPath(item.room_id)}
								className={item.read_at === null ? "chat-home-item chat-home-item-unread" : "chat-home-item"}
								onClick={() => markRead(item)}
							>
								<span className="avatar avatar-small chat-home-mark" aria-hidden="true">
									{initials(item.actor.display_name)}
								</span>
								<span className="chat-home-item-main">
									<span className="chat-home-item-head">
										<span className="chat-home-item-what">
											<strong>{item.actor.display_name}</strong> {describe(item)}
											{item.kind === "reaction" && (
												<>
													{" "}
													<span className="chat-home-item-emoji">
														<EmojiGlyph emoji={item.emoji} />
													</span>
												</>
											)}
											{item.room_name && <> in #{item.room_name}</>}
										</span>
										<time className="chat-home-time" dateTime={item.created_at} title={fullDate(item.created_at)}>
											{whenLabel(item.created_at, now)}
										</time>
									</span>
									{item.preview && <span className="chat-home-item-text">{item.preview}</span>}
								</span>
								{item.read_at === null && (
									<span className="chat-home-dot">
										<span className="visually-hidden">Unread</span>
									</span>
								)}
							</Link>
						</li>
					))}
				</ul>
			</CustomEmojiProvider>
		</section>
	);
}

// --- Drafts -------------------------------------------------------------------------------------

/**
 * The newest drafts of the person, and the number of messages that wait for their time. A draft opens its room
 * or its thread with the text in the box. The part does not show when the person has neither.
 */
function HomeDrafts({
	rooms,
	ownId,
	now,
	onOpenThread,
}: {
	rooms: readonly ChatRoom[];
	ownId: string;
	now: Date;
	onOpenThread: (roomId: string, parentId: string) => void;
}) {
	const [drafts, setDrafts] = useState<ChatDraft[]>([]);
	const [scheduled, setScheduled] = useState<ChatScheduledMessage[]>([]);
	const headingId = useId();
	const roomsById = useMemo(() => new Map(rooms.map((room) => [room.id, room])), [rooms]);

	useEffect(() => {
		let stopped = false;
		// Only the answer of the last read shows. An older answer that comes later does not replace it.
		let latest = 0;
		function load() {
			const request = ++latest;
			Promise.all([api.call("chat.list_drafts"), api.call("chat.list_scheduled_messages", { status: "pending" })])
				.then(([draftList, scheduledList]) => {
					if (stopped || request !== latest) return;
					setDrafts(draftList.drafts);
					setScheduled(scheduledList.scheduled);
				})
				.catch(() => {});
		}
		load();
		// A draft or a scheduled message of a different tab or device changes the section too.
		const stop = onPrincipalEvent((event) => {
			if (event.type === "hello" || event.type === "chat.draft" || event.type === "chat.scheduled") load();
		});
		return () => {
			stopped = true;
			stop();
		};
	}, []);

	// A draft of a room that the person left has no room to open.
	const shown = drafts.filter((draft) => roomsById.has(draft.room_id) && draft.text.trim() !== "");
	if (shown.length === 0 && scheduled.length === 0) return null;
	const next = [...scheduled].sort((a, b) => Date.parse(a.send_at) - Date.parse(b.send_at))[0];
	const nextRoom = next && roomsById.get(next.room_id);

	return (
		<section className="chat-home-section" aria-labelledby={headingId}>
			<SectionHead id={headingId} title="Drafts">
				<Link to={chatDraftsPath()} className="chat-home-all">
					{shown.length > HOME_DRAFTS ? `All ${shown.length} drafts` : "Drafts and scheduled"}
					<Icon name="chevronRight" size={14} />
				</Link>
			</SectionHead>
			{shown.length > 0 && (
				<ul className="chat-home-activity" aria-label="Drafts">
					{shown.slice(0, HOME_DRAFTS).map((draft) => {
						const room = roomsById.get(draft.room_id);
						if (!room) return null;
						return (
							<li key={`${draft.room_id}/${draft.parent_id ?? ""}`}>
								<button type="button" className="chat-home-item" onClick={() => openDraft(draft, ownId, onOpenThread)}>
									<span className="chat-home-mark chat-home-mark-room" aria-hidden="true">
										<Icon name="pencil" size={16} />
									</span>
									<span className="chat-home-item-main">
										<span className="chat-home-item-head">
											<span className="chat-home-item-what">
												Draft {draft.parent_id ? "of a reply in" : "for"} <strong>{roomTitle(room)}</strong>
											</span>
											<time className="chat-home-time" dateTime={draft.updated_at} title={fullDate(draft.updated_at)}>
												{whenLabel(draft.updated_at, now)}
											</time>
										</span>
										<span className="chat-home-item-text">{draft.text.replace(/\s+/g, " ").trim()}</span>
									</span>
								</button>
							</li>
						);
					})}
				</ul>
			)}
			{next && (
				<p className="chat-home-scheduled">
					<Icon name="clock" size={15} />
					<span>
						{plural(scheduled.length, "scheduled message")}. The next one is for{" "}
						{nextRoom ? <strong>{roomTitle(nextRoom)}</strong> : "a room"}:{" "}
						<time dateTime={next.send_at}>{fullDate(next.send_at)}</time>.
					</span>
				</p>
			)}
		</section>
	);
}

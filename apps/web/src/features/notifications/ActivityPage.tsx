import "./notifications.css";
import {
	ApiError,
	MAIL_LIMITS,
	NOTIFICATION_LIMITS,
	type Notification,
	type PendingDraft,
	SERVICES,
	type Service,
} from "@asterra/contracts";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { shortDate } from "../../lib/format.ts";
import { Icon } from "../../lib/icons.tsx";
import {
	refreshNotificationCounts,
	setNotificationCounts,
	useNotificationCounts,
} from "../../lib/notificationCounts.ts";
import { setPageTitle } from "../../lib/pageTitle.ts";
import { onPrincipalEvent, principalSocketLive } from "../../lib/principalSocket.ts";
import { Link, navigate } from "../../lib/router.tsx";
import { servicesOf } from "../../lib/services.ts";
import { useToast } from "../../lib/toast.tsx";
import { activityPath, NOTIFICATION_FILTERS, type NotificationFilter } from "../../routes.ts";
import { PageHeader } from "../../shell/PageHeader.tsx";
import { useSession } from "../auth/session.tsx";
import { CustomEmojiProvider, EmojiGlyph } from "../chat/customEmoji.tsx";
import { requestOfNotification, requestRoomText } from "../chat/memberRequests.ts";
import { MemberRequestActions, ShareRequestActions } from "../chat/RequestActions.tsx";
import { shareRequestOfNotification, shareRoleVerb } from "../chat/shareRequests.ts";
import { draftSubject, holdText, recipientsLine } from "../mail/approvals.ts";
import { DraftActions } from "../mail/DraftActions.tsx";
import { describe, emptyText, FILTER_LABELS, listInput, showsIn, targetOf } from "./notifications.ts";

type MailApproval = Extract<Notification, { kind: "mail_approval" }>;

/** The drafts of `mail.list_pending_drafts` by id, and the error of the last load. */
interface DraftApprovals {
	drafts: Map<string, PendingDraft>;
	error: string | null;
}

const isService = (value: string): value is Service => (SERVICES as readonly string[]).includes(value);

const SOURCE_LABELS: Readonly<Record<Notification["source"], string>> = {
	chat: "Chat",
	mail: "Mail",
	drive: "Drive",
	calendar: "Calendar",
};

/**
 * The Activity page: one feed of the notifications of Chat, Mail, Drive and Calendar, with one filter. An item of a decision has
 * its buttons. Each other item opens its message or its event. The page calls only notifications.* for the feed.
 */
export function ActivityPage({ filter }: { filter: NotificationFilter }) {
	const toast = useToast();
	const services = servicesOf(useSession().whoami);
	const counts = useNotificationCounts();
	const [items, setItems] = useState<Notification[]>([]);
	const [nextCursor, setNextCursor] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [loadingMore, setLoadingMore] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// The drafts that the person can decide now, for the items of the kind `mail_approval`. Null until a load.
	const [approvals, setApprovals] = useState<DraftApprovals | null>(null);

	useEffect(() => {
		setPageTitle(filter === "all" ? "Activity – Asterra" : `${FILTER_LABELS[filter]} – Activity – Asterra`);
	}, [filter]);

	// The number of the last load from the start of the list. A load from before a new filter or an event can end
	// after the new one. Its result is old, and must not replace the new list.
	const generation = useRef(0);

	// The number of items that the page shows, so a load after an event keeps the pages of **Load more**.
	const shownCount = useRef(0);
	shownCount.current = items.length;

	const load = useCallback(
		async (cursor: string | null, limit?: number) => {
			if (!cursor) generation.current++;
			const started = generation.current;
			const old = () => started !== generation.current;
			if (cursor) setLoadingMore(true);
			setError(null);
			try {
				const page = await api.call("notifications.list", listInput(filter, cursor, limit));
				if (old()) return;
				// One call gives the mail of each approval item of the page: the subject and the recipients. The items
				// show only after it, so an item does not show with the drafts of an earlier load.
				let drafts: PendingDraft[] | null = null;
				let draftsError: string | null = null;
				if (page.items.some((item) => item.kind === "mail_approval")) {
					try {
						drafts = await approvalDrafts(page.items);
					} catch (caught) {
						draftsError = errorMessage(caught);
					}
				}
				if (old()) return;
				if (drafts !== null) {
					// A load from the start replaces the drafts. **Load more** keeps the drafts of the pages before it: a draft
					// that one of them read by its id is not in the list of this load.
					const loaded = drafts;
					setApprovals((current) => {
						const merged = new Map(cursor ? current?.drafts : undefined);
						for (const draft of loaded) merged.set(draft.id, draft);
						return { drafts: merged, error: null };
					});
				} else if (draftsError !== null) {
					const failure = draftsError;
					setApprovals((current) => ({ drafts: current?.drafts ?? new Map(), error: failure }));
				}
				setItems((current) => (cursor ? [...current, ...page.items] : page.items));
				setNextCursor(page.next_cursor);
				setNotificationCounts(page);
			} catch (caught) {
				if (!old()) setError(errorMessage(caught));
			} finally {
				if (!old()) {
					setLoading(false);
					setLoadingMore(false);
				}
			}
		},
		[filter],
	);

	useEffect(() => {
		setLoading(true);
		setItems([]);
		setNextCursor(null);
		void load(null);
	}, [load]);

	// A load again of the items of the page: as many as the page shows, at most one full page of the server.
	const lastLoad = useRef(0);
	const reload = useCallback(() => {
		lastLoad.current = Date.now();
		const size = Math.min(Math.max(shownCount.current, NOTIFICATION_LIMITS.defaultPage), NOTIFICATION_LIMITS.pageSize);
		void load(null, size);
	}, [load]);

	// A change of the feed, from this tab or a different client, loads the page again.
	useEffect(
		() =>
			onPrincipalEvent((event) => {
				if (event.type === "notifications.changed" || event.type === "hello") reload();
			}),
		[reload],
	);

	// A net for a lost event: while the tab shows, the page loads again each minute, and each 5 seconds while the
	// events socket is not connected.
	useEffect(() => {
		lastLoad.current = Date.now();
		const timer = setInterval(() => {
			if (document.visibilityState !== "visible") return;
			const every = principalSocketLive() ? 60_000 : 5_000;
			if (Date.now() - lastLoad.current >= every) reload();
		}, 5_000);
		return () => clearInterval(timer);
	}, [reload]);

	async function markAllRead() {
		try {
			setNotificationCounts(await api.call("notifications.mark_read", {}));
			const now = new Date().toISOString();
			setItems((current) =>
				current.map((item) => ({ ...item, read_at: item.read_at ?? now })).filter((item) => showsIn(filter, item)),
			);
		} catch (caught) {
			toast({ message: errorMessage(caught), tone: "error" });
		}
	}

	async function openItem(item: Notification, target: string) {
		if (item.read_at === null) {
			try {
				setNotificationCounts(await api.call("notifications.mark_read", { notification_id: item.id }));
			} catch {
				// The page opens also when the mark fails.
			}
		}
		navigate(target);
	}

	// The server removed the item with its request or its draft, so the counts change.
	function removeItem(item: Notification) {
		setItems((current) => current.filter((other) => other.id !== item.id));
		void refreshNotificationCounts();
	}

	const unread = counts?.unread ?? 0;
	// The filter of a product shows only while the product is on. The filter of the page stays, for an old link.
	const filters = NOTIFICATION_FILTERS.filter(
		(value) => value === filter || !isService(value) || services.includes(value),
	);

	return (
		<main id="main" className="page-main notifications-page" tabIndex={-1}>
			<PageHeader title="Activity" icon="bell">
				{unread > 0 && (
					<button type="button" className="button button-small" onClick={() => void markAllRead()}>
						Mark all read ({unread})
					</button>
				)}
			</PageHeader>
			<div className="page notifications-body">
				<nav className="notifications-filters" aria-label="Notification filters">
					{filters.map((value) => (
						<Link
							key={value}
							to={activityPath(value)}
							className="notifications-filter"
							aria-current={value === filter ? "page" : undefined}
						>
							{FILTER_LABELS[value]}
							{value === "decisions" && (counts?.decisions ?? 0) > 0 && (
								<span className="notifications-filter-count">
									<span aria-hidden="true">{counts?.decisions}</span>
									<span className="visually-hidden">, {counts?.decisions} waiting</span>
								</span>
							)}
						</Link>
					))}
				</nav>
				{loading && (
					<p className="notifications-state" role="status">
						Loading notifications…
					</p>
				)}
				{error && (
					<div className="notifications-state" role="alert">
						<p className="form-error">{error}</p>
						<button type="button" className="button button-small" onClick={() => void load(null)}>
							Try again
						</button>
					</div>
				)}
				{!loading && !error && items.length === 0 && (
					<div className="notifications-state notifications-empty">
						<Icon name="bell" size={24} />
						<p>{emptyText(filter)}</p>
					</div>
				)}
				<CustomEmojiProvider>
					<ul className="notifications-list" aria-label={`${FILTER_LABELS[filter]} notifications`}>
						{items.map((item) => (
							<li
								key={item.id}
								className={item.read_at === null ? "notifications-item notifications-unread" : "notifications-item"}
							>
								<NotificationItem
									item={item}
									approvals={approvals}
									onOpen={(target) => void openItem(item, target)}
									onGone={() => removeItem(item)}
								/>
							</li>
						))}
					</ul>
				</CustomEmojiProvider>
				{nextCursor && !loading && (
					<p className="notifications-more">
						<button type="button" className="button" disabled={loadingMore} onClick={() => void load(nextCursor)}>
							{loadingMore ? "Loading…" : "Load more"}
						</button>
					</p>
				)}
			</div>
		</main>
	);
}

/** The head of an item: the actor, what the actor did, the product and the time. */
function ItemHead({ item, children }: { item: Notification; children?: ReactNode }) {
	return (
		<div className="notifications-head">
			<span className="notifications-actor">
				{item.kind === "calendar_reminder" ? "Calendar" : item.actor.display_name}
			</span>
			{/* The agent of a held mail is named as an agent. The texts of the other kinds read as a sentence. */}
			{item.kind === "mail_approval" && <span className="kind kind-agent">agent</span>}{" "}
			<span className="notifications-action">{describe(item)}</span>
			{children}
			<span className="notifications-source">{SOURCE_LABELS[item.source]}</span>
			<time className="notifications-time" dateTime={item.created_at}>
				{shortDate(item.created_at)}
			</time>
			{item.read_at === null && <span className="visually-hidden">, unread</span>}
		</div>
	);
}

function NotificationItem({
	item,
	approvals,
	onOpen,
	onGone,
}: {
	item: Notification;
	approvals: DraftApprovals | null;
	onOpen: (target: string) => void;
	onGone: () => void;
}) {
	switch (item.kind) {
		case "member_request": {
			// The person is usually not a member of the room, and the item is not about a message. So it is not a link.
			const request = requestOfNotification(item);
			return (
				<div className="notifications-card">
					<ItemHead item={item}>
						{" "}
						<span className="notifications-actor">{request.subjectName}</span>
						{item.subject.kind === "agent" && <span className="kind kind-agent">agent</span>}{" "}
						<span className="notifications-action">to {requestRoomText(item.room_name)}</span>
					</ItemHead>
					<p className="notifications-preview">
						You manage this account. The agent cannot add it to the room without your approval.
					</p>
					<MemberRequestActions request={request} onGone={onGone} />
				</div>
			);
		}
		case "share_request": {
			// The person can have no access to the item, so the item is not a link to the file.
			const request = shareRequestOfNotification(item);
			return (
				<div className="notifications-card">
					<ItemHead item={item}>
						{" "}
						<span className="notifications-actor">“{request.itemName}”</span>{" "}
						<span className="notifications-action">with</span>{" "}
						<span className="notifications-actor">{request.subjectName}</span>
						{item.subject.kind === "agent" && <span className="kind kind-agent">agent</span>}
					</ItemHead>
					<p className="notifications-preview">
						You manage this account. The agent cannot share the item with it without your approval. After an approval,
						the account can {shareRoleVerb(request.role)} the item. A grant on a folder also covers what the folder
						holds later.
					</p>
					<ShareRequestActions request={request} onGone={onGone} />
				</div>
			);
		}
		case "mail_approval":
			return <MailApprovalItem item={item} approvals={approvals} onGone={onGone} />;
		default: {
			const target = targetOf(item);
			return (
				<button type="button" className="notifications-button" onClick={() => target && onOpen(target)}>
					<ItemHead item={item}>
						{item.kind === "reaction" && (
							<span className="notifications-emoji">
								<EmojiGlyph emoji={item.emoji} />
							</span>
						)}
						{item.kind !== "calendar_reminder" && item.room_name && (
							<span className="notifications-room">in #{item.room_name}</span>
						)}
					</ItemHead>
					{item.preview && <p className="notifications-preview">{item.preview}</p>}
				</button>
			);
		}
	}
}

/**
 * The drafts that the person can decide now, for the approval items of a page. `mail.list_pending_drafts` gives the
 * newest drafts only. When the list is full, a draft that is not in it can still wait, so each such draft of the
 * page is read by its id. A draft with a decision, or one that the person cannot read, is not in the result.
 */
async function approvalDrafts(items: readonly Notification[]): Promise<PendingDraft[]> {
	const { drafts } = await api.call("mail.list_pending_drafts");
	if (drafts.length < MAIL_LIMITS.pendingDraftList) return drafts;
	const listed = new Set(drafts.map((draft) => draft.id));
	const missing = items.flatMap((item) =>
		item.kind === "mail_approval" && !listed.has(item.draft.draft_id) ? [item.draft.draft_id] : [],
	);
	const read = await Promise.all(
		missing.map(async (draftId) => {
			try {
				const draft = await api.call("mail.get_pending_draft", { draft_id: draftId });
				return draft.status === "pending" ? draft : null;
			} catch (caught) {
				if (caught instanceof ApiError && (caught.code === "not_found" || caught.code === "forbidden")) return null;
				throw caught;
			}
		}),
	);
	return [...drafts, ...read.filter((draft) => draft !== null)];
}

/**
 * An item of the kind `mail_approval`: the outbound policy of an agent held a mail, and it waits for the person.
 * The item has only the ids of the draft. The mail comes from Mail, with the rights of the person.
 */
function MailApprovalItem({
	item,
	approvals,
	onGone,
}: {
	item: MailApproval;
	approvals: DraftApprovals | null;
	onGone: () => void;
}) {
	const draft = approvals?.drafts.get(item.draft.draft_id) ?? null;
	const error = approvals?.error ?? null;
	// A draft that is not in the list has a decision, or the person cannot decide it now: no question stays.
	const gone = approvals !== null && error === null && draft === null;
	// The parent makes a new function on each render. The effect must not run again for it.
	const goneRef = useRef(onGone);
	useEffect(() => {
		goneRef.current = onGone;
	});
	useEffect(() => {
		if (gone) goneRef.current();
	}, [gone]);

	return (
		<div className="notifications-card">
			<ItemHead item={item} />
			{draft ? (
				<>
					<p className="notifications-preview">
						“{draftSubject(draft)}” {recipientsLine(draft)} {holdText(draft)}
					</p>
					<DraftActions draft={draft} onGone={onGone} />
				</>
			) : (
				<p className="notifications-preview">{error ?? "Loading the mail…"}</p>
			)}
		</div>
	);
}

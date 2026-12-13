import "./overview.css";
import type { Mailbox, PendingDraft, ThreadSummary } from "@asterra/contracts";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { fullDate, initials, participantsLabel, plural } from "../../lib/format.ts";
import { Icon, type IconName } from "../../lib/icons.tsx";
import { createLimiter } from "../../lib/limiter.ts";
import { setPageTitle } from "../../lib/pageTitle.ts";
import { Link } from "../../lib/router.tsx";
import { approvalsPath, INBOX_PATH, screenerPath, threadPath, viewPath } from "../../routes.ts";
import { PageHeader } from "../../shell/PageHeader.tsx";
import { useSession } from "../auth/session.tsx";
import { greeting, whenLabel } from "../chat/home.ts";
import { draftSubject } from "./approvals.ts";
import type { Profile } from "./data.ts";
import { rightsNotice } from "./mailboxNav.ts";
import {
	approvalFrom,
	type CardCount,
	cardLabel,
	cardMailboxId,
	cardName,
	countLabel,
	isGone,
	keepOrder,
	kindBadge,
	moreUnread,
	needsThreads,
	OVERVIEW_AGENTS,
	OVERVIEW_APPROVALS,
	OVERVIEW_CARDS,
	OVERVIEW_ORDER_WAIT_MS,
	OVERVIEW_POLL_MS,
	OVERVIEW_QUERY,
	OVERVIEW_THREADS,
	overviewMailboxes,
	ownDraftsText,
	rankCards,
	rightsBadge,
	shownItems,
	summaryLine,
	unreadText,
} from "./overview.ts";

export interface MailOverviewProps {
	/** The mailboxes that the person can use, from the shell. Null while they load, or after a read that failed. */
	mailboxes: readonly Mailbox[] | null;
	/** True when the newest read of the mailboxes failed. */
	mailboxesFailed: boolean;
	/** Reads the mailboxes again. */
	onReloadMailboxes: () => void;
	/** The counts of the own mailbox, from the profile poll of the mail app. Null while they load. */
	ownProfile: Profile | null;
	/** The drafts that wait for the approval of the person. Null while they load. */
	pendingDrafts: readonly PendingDraft[] | null;
	/** The drafts of the person that wait for a different person. Null while they load. */
	ownDrafts: readonly PendingDraft[] | null;
}

/** The unread conversations of one card. */
type CardThreads = { status: "ready"; threads: ThreadSummary[] } | { status: "error" };

/**
 * The overview of Mail (`/mail`), for a person with more than one mailbox. It tells the person where to start: the
 * mail that waits for their approval, and a card for each mailbox with its newest unread conversations. Each row
 * opens its place. The mailboxes with unread mail come first.
 *
 * The page calls only operations of the contracts: `mail.get_profile` for the counts of each mailbox other than
 * the own one, and `mail.list_threads` for the unread conversations of a card that shows. The mailboxes of agents
 * get no read: their unread state is the state of the agent.
 */
export function MailOverview({
	mailboxes,
	mailboxesFailed,
	onReloadMailboxes,
	ownProfile,
	pendingDrafts,
	ownDrafts,
}: MailOverviewProps) {
	const principal = useSession().whoami.principal;
	const now = useClock();
	const { cards, agents } = useMemo(() => overviewMailboxes(mailboxes), [mailboxes]);
	const { counts, retry } = useCardCounts(cards, ownProfile, onReloadMailboxes);
	const order = useCardOrder(mailboxes !== null, cards, counts);
	const listFailed = mailboxes === null && mailboxesFailed;

	const ready = cards.map((mailbox) => counts.get(mailbox.id)).filter((count) => count?.status === "ready");
	const unread = ready.reduce((sum, count) => sum + count.unread, 0);
	const summary = listFailed
		? "Your mailboxes did not load."
		: summaryLine({
				loading: order === null,
				unread,
				unreadMailboxes: ready.filter((count) => count.unread > 0).length,
				approvals: pendingDrafts?.length ?? 0,
				screener: ready.reduce((sum, count) => sum + count.screener, 0),
				failed: cards.filter((mailbox) => {
					const count = counts.get(mailbox.id);
					return count?.status === "error" && !count.gone;
				}).length,
			});

	useEffect(() => {
		setPageTitle(`Mail overview${unread > 0 ? ` (${unread})` : ""} – Asterra`);
	}, [unread]);

	return (
		<main id="main" className="mail-main" tabIndex={-1}>
			<PageHeader title="Mail" icon="mail" />
			<div className="mail-home">
				<div className="mail-home-inner">
					<header>
						<h2 className="mail-home-title">{greeting(principal.display_name, now)}</h2>
						<p className="mail-home-summary">{summary}</p>
					</header>
					{listFailed ? (
						<div className="mail-home-problem" role="alert">
							<p>Mail did not get the list of your mailboxes.</p>
							<button type="button" className="button" onClick={onReloadMailboxes}>
								Try again
							</button>
							<Link to={INBOX_PATH}>Go to the inbox</Link>
						</div>
					) : order === null ? (
						<OverviewLoading cards={Math.min(Math.max(cards.length, 4), OVERVIEW_CARDS)} />
					) : (
						<div className="mail-home-sections">
							<ApprovalsSection pending={pendingDrafts ?? []} own={ownDrafts ?? []} mailboxes={mailboxes} now={now} />
							<MailboxesSection
								cards={cards}
								order={order}
								counts={counts}
								now={now}
								onGone={onReloadMailboxes}
								onRetry={retry}
							/>
							<AgentsSection agents={agents} />
						</div>
					)}
				</div>
			</div>
		</main>
	);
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

/**
 * The counts of each card. The own mailbox gets them from the profile poll of the mail app. Each other card reads
 * `mail.get_profile` at the start, then each minute while the tab is visible, and on a focus of the window. At
 * most 4 reads run at the same time. A read that fails after a good one keeps the counts that show. A read that
 * finds that the person cannot use the mailbox now reads the list of the mailboxes again, so the card goes away.
 */
function useCardCounts(
	cards: readonly Mailbox[],
	ownProfile: Profile | null,
	onGone: () => void,
): { counts: ReadonlyMap<string, CardCount>; retry: (id: string) => void } {
	const [others, setOthers] = useState<ReadonlyMap<string, CardCount>>(new Map());
	const limiter = useMemo(() => createLimiter(4), []);
	/** The number of the newest read of each mailbox. Only its answer counts. */
	const reads = useRef(new Map<string, number>());
	const goneRef = useRef(onGone);
	useEffect(() => {
		goneRef.current = onGone;
	});
	const otherIds = useMemo(
		() =>
			cards
				.filter((mailbox) => mailbox.kind !== "personal")
				.map((mailbox) => mailbox.id)
				.join(" "),
		[cards],
	);

	const read = useCallback(
		(id: string) => {
			const number = (reads.current.get(id) ?? 0) + 1;
			reads.current.set(id, number);
			const store = (update: (previous: CardCount | undefined) => CardCount) =>
				setOthers((current) => {
					if (reads.current.get(id) !== number) return current;
					return new Map(current).set(id, update(current.get(id)));
				});
			limiter
				.run(() => api.call("mail.get_profile", { mailbox_id: id }))
				.then(
					(profile) =>
						store(() => ({
							status: "ready",
							unread: profile.inbox_unread,
							screener: profile.screener_pending,
							version: profile.version,
						})),
					(error: unknown) => {
						const gone = isGone(error);
						if (gone) goneRef.current();
						store((previous) => (previous?.status === "ready" && !gone ? previous : { status: "error", gone }));
					},
				);
		},
		[limiter],
	);

	useEffect(() => {
		const ids = otherIds ? otherIds.split(" ") : [];
		// A mailbox that left the list gets no answer. Its newest read does not count.
		for (const id of reads.current.keys()) if (!ids.includes(id)) reads.current.delete(id);
		const readAll = () => {
			for (const id of ids) read(id);
		};
		readAll();
		const readIfVisible = () => {
			if (document.visibilityState === "visible") readAll();
		};
		const timer = window.setInterval(readIfVisible, OVERVIEW_POLL_MS);
		window.addEventListener("focus", readIfVisible);
		return () => {
			window.clearInterval(timer);
			window.removeEventListener("focus", readIfVisible);
		};
	}, [otherIds, read]);

	/** "Try again" of a card: it shows its placeholders until the read ends. */
	const retry = useCallback(
		(id: string) => {
			setOthers((current) => new Map(current).set(id, { status: "loading" }));
			read(id);
		},
		[read],
	);

	const counts = useMemo(() => {
		const all = new Map<string, CardCount>();
		for (const mailbox of cards) {
			if (mailbox.kind === "personal") {
				all.set(
					mailbox.id,
					ownProfile
						? {
								status: "ready",
								unread: ownProfile.inbox_unread,
								screener: ownProfile.screener_pending,
								version: ownProfile.version,
							}
						: { status: "loading" },
				);
			} else {
				all.set(mailbox.id, others.get(mailbox.id) ?? { status: "loading" });
			}
		}
		return all;
	}, [cards, ownProfile, others]);
	return { counts, retry };
}

/**
 * The order of the cards. The page makes it one time for each visit: when each count is ready or failed, or after
 * 4 seconds. After that, no card moves (`keepOrder`): a new mailbox goes to the end. Null until the order is made.
 */
function useCardOrder(
	listed: boolean,
	cards: readonly Mailbox[],
	counts: ReadonlyMap<string, CardCount>,
): string[] | null {
	const [first, setFirst] = useState<string[] | null>(null);
	const latest = useRef({ cards, counts });
	useEffect(() => {
		latest.current = { cards, counts };
	});
	const settled = listed && cards.every((mailbox) => counts.get(mailbox.id)?.status !== "loading");

	useEffect(() => {
		if (first !== null || !listed) return;
		if (settled) {
			setFirst(rankCards(cards, counts));
			return;
		}
		const timer = window.setTimeout(
			() => setFirst(rankCards(latest.current.cards, latest.current.counts)),
			OVERVIEW_ORDER_WAIT_MS,
		);
		return () => window.clearTimeout(timer);
	}, [first, listed, settled, cards, counts]);

	return useMemo(() => (first === null ? null : keepOrder(first, rankCards(cards, counts))), [first, cards, counts]);
}

/** The placeholders of the page while the list of the mailboxes or the counts load. */
function OverviewLoading({ cards }: { cards: number }) {
	return (
		<div className="mail-home-sections" aria-busy="true">
			<p className="visually-hidden" role="status">
				Loading your mailboxes…
			</p>
			<div aria-hidden="true">
				<span className="mail-home-bone mail-home-bone-heading" />
				<div className="mail-home-cards">
					{Array.from({ length: cards }, (_, index) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: the placeholders have no identity.
						<span key={index} className="mail-home-bone mail-home-bone-card" />
					))}
				</div>
			</div>
		</div>
	);
}

/** The heading of a section, with an optional link at the right. */
function SectionHead({ id, title, link }: { id: string; title: string; link?: { to: string; text: string } }) {
	return (
		<div className="mail-home-head">
			<h2 className="mail-home-heading" id={id}>
				{title}
			</h2>
			{link && (
				<Link to={link.to} className="mail-home-all">
					{link.text}
					<Icon name="chevronRight" size={14} />
				</Link>
			)}
		</div>
	);
}

/** The mail that waits for the approval of the person, and one line about the mail of the person that waits. */
function ApprovalsSection({
	pending,
	own,
	mailboxes,
	now,
}: {
	pending: readonly PendingDraft[];
	own: readonly PendingDraft[];
	mailboxes: readonly Mailbox[] | null;
	now: Date;
}) {
	const headingId = useId();
	const ownId = useSession().whoami.principal.id;
	if (pending.length === 0 && own.length === 0) return null;
	const ownText = ownDraftsText(own.length);
	return (
		<section aria-labelledby={headingId}>
			<SectionHead
				id={headingId}
				title="Waiting for your approval"
				link={{
					to: approvalsPath(),
					text: pending.length > OVERVIEW_APPROVALS ? `All ${pending.length} approvals` : "All approvals",
				}}
			/>
			{pending.length > 0 && (
				<ul className="mail-home-approvals" aria-label="Mail that waits for your approval">
					{pending.slice(0, OVERVIEW_APPROVALS).map((draft) => {
						const from = approvalFrom(draft, mailboxes, ownId);
						return (
							<li key={draft.id}>
								<Link to={approvalsPath({ draftId: draft.id })} className="mail-home-approval">
									<span className="avatar avatar-small" aria-hidden="true">
										{initials(draft.agent.display_name)}
									</span>
									<span className="mail-home-approval-main">
										<span className="mail-home-approval-what">
											<span>
												<strong>{draft.agent.display_name}</strong> wants to send
												{from && (
													<>
														{" "}
														from <strong>{from}</strong>
													</>
												)}
											</span>
											<time className="mail-home-time" dateTime={draft.created_at} title={fullDate(draft.created_at)}>
												{whenLabel(draft.created_at, now)}
											</time>
										</span>
										<span className="mail-home-approval-subject">{draftSubject(draft)}</span>
									</span>
								</Link>
							</li>
						);
					})}
				</ul>
			)}
			{own.length > 0 && (
				<p className="mail-home-own">
					<Icon name="clock" size={15} />
					<span>
						{ownText.before}
						<Link to={approvalsPath()}>{ownText.link}</Link>.
					</span>
				</p>
			)}
		</section>
	);
}

/** A card for each own, team and delegated mailbox, in the order of `useCardOrder`. */
function MailboxesSection({
	cards,
	order,
	counts,
	now,
	onGone,
	onRetry,
}: {
	cards: readonly Mailbox[];
	order: readonly string[];
	counts: ReadonlyMap<string, CardCount>;
	now: Date;
	onGone: () => void;
	onRetry: (id: string) => void;
}) {
	const headingId = useId();
	const [expanded, setExpanded] = useState(false);
	const [focusId, setFocusId] = useState<string | null>(null);
	const listRef = useRef<HTMLUListElement>(null);
	const byId = useMemo(() => new Map(cards.map((mailbox) => [mailbox.id, mailbox])), [cards]);
	const ordered = useMemo(
		() => order.map((id) => byId.get(id)).filter((mailbox) => mailbox !== undefined),
		[order, byId],
	);
	const { shown, more } = useMemo(() => shownItems(ordered, expanded, OVERVIEW_CARDS), [ordered, expanded]);
	const threads = useCardThreads(shown, counts, onGone);

	// After "Show more", the focus goes to the first card that was hidden.
	useEffect(() => {
		if (!focusId) return;
		const card = listRef.current?.querySelector<HTMLElement>(`[data-card="${CSS.escape(focusId)}"] a`);
		card?.focus();
		setFocusId(null);
	}, [focusId]);

	return (
		<section aria-labelledby={headingId}>
			<SectionHead id={headingId} title="Mailboxes" />
			<ul className="mail-home-cards" aria-label="Your mailboxes" ref={listRef}>
				{shown.map((mailbox) => (
					<MailboxCard
						key={mailbox.id}
						mailbox={mailbox}
						count={counts.get(mailbox.id)}
						threads={threads.get(mailbox.id)}
						now={now}
						onRetry={() => onRetry(mailbox.id)}
					/>
				))}
			</ul>
			{more > 0 && (
				<button
					type="button"
					className="button button-small mail-home-more"
					onClick={() => {
						setExpanded(true);
						setFocusId(ordered[OVERVIEW_CARDS]?.id ?? null);
					}}
				>
					Show {more} more {more === 1 ? "mailbox" : "mailboxes"}
				</button>
			)}
		</section>
	);
}

/**
 * The unread conversations of each card that shows. A card reads them when it has unread mail and its mailbox
 * changed since its last read (`needsThreads`). A later read keeps the rows that show until it ends.
 */
function useCardThreads(
	shown: readonly Mailbox[],
	counts: ReadonlyMap<string, CardCount>,
	onGone: () => void,
): ReadonlyMap<string, CardThreads> {
	const [threads, setThreads] = useState<ReadonlyMap<string, CardThreads>>(new Map());
	const limiter = useMemo(() => createLimiter(4), []);
	/** The version of the counts of each card at the start of its last read. */
	const versions = useRef(new Map<string, number>());
	const goneRef = useRef(onGone);
	useEffect(() => {
		goneRef.current = onGone;
	});

	useEffect(() => {
		for (const mailbox of shown) {
			const count = counts.get(mailbox.id);
			if (count?.status !== "ready" || !needsThreads(count, versions.current.get(mailbox.id) ?? null)) continue;
			const version = count.version;
			versions.current.set(mailbox.id, version);
			const store = (update: (previous: CardThreads | undefined) => CardThreads) =>
				setThreads((current) => {
					// A newer read of the card started: its answer is the one that shows.
					if (versions.current.get(mailbox.id) !== version) return current;
					return new Map(current).set(mailbox.id, update(current.get(mailbox.id)));
				});
			const mailboxId = cardMailboxId(mailbox);
			limiter
				.run(() =>
					api.call("mail.list_threads", {
						...(mailboxId ? { mailbox_id: mailboxId } : {}),
						query: OVERVIEW_QUERY,
						limit: OVERVIEW_THREADS,
					}),
				)
				.then(
					(page) => store(() => ({ status: "ready", threads: page.threads })),
					(error: unknown) => {
						if (isGone(error)) goneRef.current();
						// The next change of the mailbox reads again.
						versions.current.delete(mailbox.id);
						setThreads((current) =>
							current.get(mailbox.id)?.status === "ready"
								? current
								: new Map(current).set(mailbox.id, { status: "error" }),
						);
					},
				);
		}
	}, [shown, counts, limiter]);

	return threads;
}

/** The icon of a mailbox, as in the sidebar. */
function mailboxIcon(mailbox: Pick<Mailbox, "kind" | "service">): IconName {
	switch (mailbox.kind) {
		case "personal":
			return "mail";
		case "team":
			return "team";
		case "delegated":
			return "user";
		default:
			return mailbox.service ? "settings" : "bot";
	}
}

/** The badges of the kind and of the rights of a mailbox. A screen reader gets them in the name of the link. */
function Badges({ mailbox }: { mailbox: Mailbox }) {
	const kind = kindBadge(mailbox);
	const rights = mailbox.kind === "agent" ? null : rightsBadge(mailbox.scopes);
	const notice = rights
		? rightsNotice(
				{ modify: mailbox.scopes.includes("mail.modify"), send: mailbox.scopes.includes("mail.send") },
				"this mailbox",
			)
		: null;
	return (
		<>
			{kind && (
				<span className="kind kind-agent" aria-hidden="true">
					{kind}
				</span>
			)}
			{rights && (
				<span className="kind kind-human" aria-hidden="true" title={notice ?? undefined}>
					{rights}
				</span>
			)}
		</>
	);
}

/** One mailbox: its name and counts, its newest unread conversations, and links to the rest. */
function MailboxCard({
	mailbox,
	count,
	threads,
	now,
	onRetry,
}: {
	mailbox: Mailbox;
	count: CardCount | undefined;
	threads: CardThreads | undefined;
	now: Date;
	onRetry: () => void;
}) {
	const mailboxId = cardMailboxId(mailbox);
	const inbox = { kind: "system", view: "inbox" } as const;
	const name = cardName(mailbox);
	const unread = count?.status === "ready" ? count.unread : 0;
	const rows = unread > 0 && threads?.status === "ready" ? threads.threads.slice(0, OVERVIEW_THREADS) : [];
	const more = count?.status === "ready" ? moreUnread(unread, rows.length) : 0;
	const screener = count?.status === "ready" ? count.screener : 0;
	const rowsLoading = unread > 0 && threads === undefined;
	return (
		<li className={unread > 0 ? "mail-home-card mail-home-card-unread" : "mail-home-card"} data-card={mailbox.id}>
			<div className="mail-home-card-head">
				<span className="mail-home-mark" aria-hidden="true">
					<Icon name={mailboxIcon(mailbox)} size={18} />
				</span>
				<span className="mail-home-card-names">
					<span className="mail-home-card-top">
						<h3 className="mail-home-name">
							<Link to={viewPath(inbox, mailboxId)} aria-label={cardLabel(mailbox, count)}>
								{name}
							</Link>
						</h3>
						<Badges mailbox={mailbox} />
					</span>
					<span className="mail-home-address" aria-hidden="true">
						{mailbox.address}
					</span>
				</span>
				{unread > 0 && (
					<span className="mail-home-count" aria-hidden="true">
						{countLabel(unread)}
					</span>
				)}
				<Icon name="chevronRight" size={16} />
			</div>
			{count === undefined || count.status === "loading" || rowsLoading ? (
				<div className="mail-home-threads" aria-hidden="true">
					<span className="mail-home-bone mail-home-bone-line" />
					<span className="mail-home-bone mail-home-bone-line" />
				</div>
			) : count.status === "error" ? (
				count.gone ? (
					<p className="mail-home-clear">You cannot use this mailbox now.</p>
				) : (
					<div className="mail-home-card-problem" role="alert">
						<p>This mailbox did not load.</p>
						<button type="button" className="button button-small" onClick={onRetry}>
							Try again
						</button>
					</div>
				)
			) : unread === 0 ? (
				<p className="mail-home-clear">
					<Icon name="check" size={16} />
					No unread mail.
				</p>
			) : rows.length > 0 ? (
				<ul className="mail-home-threads" aria-label={`Unread conversations in ${name}`}>
					{rows.map((thread) => (
						<li key={thread.id}>
							<Link to={threadPath(inbox, thread.id, mailboxId)} className="mail-home-thread">
								<span className="mail-home-thread-top">
									<span className="mail-home-from">{participantsLabel(thread.participants, mailbox.address)}</span>
									{thread.message_count > 1 && (
										<span className="mail-home-thread-count">
											{thread.message_count}
											<span className="visually-hidden"> messages</span>
										</span>
									)}
									<time
										className="mail-home-time"
										dateTime={thread.last_message_at}
										title={fullDate(thread.last_message_at)}
									>
										{whenLabel(thread.last_message_at, now)}
									</time>
								</span>
								<span className="mail-home-subject">{thread.subject.trim() || "(no subject)"}</span>
							</Link>
						</li>
					))}
				</ul>
			) : null}
			{(more > 0 || screener > 0) && (
				<div className="mail-home-card-foot">
					{more > 0 && (
						<Link
							to={viewPath({ kind: "search", query: OVERVIEW_QUERY }, mailboxId)}
							className="mail-home-foot-link"
							aria-label={`${rows.length > 0 ? `${more} more unread` : unreadText(more)} in ${name}`}
						>
							<Icon name="mail" size={15} />
							<span>
								<strong>{rows.length > 0 ? `${more} more` : more}</strong> unread
							</span>
						</Link>
					)}
					{screener > 0 && (
						<Link
							to={screenerPath(mailboxId)}
							className="mail-home-foot-link"
							aria-label={`${plural(screener, "sender")} ${screener === 1 ? "waits" : "wait"} in the Screener of ${name}`}
						>
							<Icon name="eye" size={15} />
							<span>
								<strong>{plural(screener, "sender")}</strong> {screener === 1 ? "waits" : "wait"} in the Screener
							</span>
						</Link>
					)}
				</div>
			)}
		</li>
	);
}

/** The mailboxes of agents and service accounts, for an owner or an admin. Each row opens the inbox, without a read. */
function AgentsSection({ agents }: { agents: readonly Mailbox[] }) {
	const headingId = useId();
	const [expanded, setExpanded] = useState(false);
	if (agents.length === 0) return null;
	const { shown, more } = shownItems(agents, expanded, OVERVIEW_AGENTS);
	return (
		<section aria-labelledby={headingId}>
			<SectionHead id={headingId} title="Agent mailboxes" />
			<p className="mail-home-note">You can read these mailboxes. You cannot change them or send from them.</p>
			<ul className="mail-home-rows" aria-label="Agent mailboxes">
				{shown.map((mailbox) => (
					<li key={mailbox.id}>
						<Link
							to={viewPath({ kind: "system", view: "inbox" }, mailbox.id)}
							className="mail-home-row"
							aria-label={`${mailbox.display_name}, ${mailbox.service ? "service account" : "agent"}, ${mailbox.address}`}
						>
							<span className="mail-home-mark" aria-hidden="true">
								<Icon name={mailboxIcon(mailbox)} size={18} />
							</span>
							<span className="mail-home-row-main">
								<span className="mail-home-card-top">
									<span className="mail-home-name">{mailbox.display_name}</span>
									<Badges mailbox={mailbox} />
								</span>
								<span className="mail-home-address">{mailbox.address}</span>
							</span>
							<Icon name="chevronRight" size={16} />
						</Link>
					</li>
				))}
			</ul>
			{more > 0 && (
				<button type="button" className="button button-small mail-home-more" onClick={() => setExpanded(true)}>
					Show {more} more agent {more === 1 ? "mailbox" : "mailboxes"}
				</button>
			)}
		</section>
	);
}

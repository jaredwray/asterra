import type { AssignmentMarker, Label, ThreadSummary } from "@asterra/contracts";
import { useEffect, useRef } from "react";
import { participantsLabel, shortDate } from "../../lib/format.ts";
import { Icon } from "../../lib/icons.tsx";
import { Link } from "../../lib/router.tsx";
import { type MailView, mailboxKindOf, threadPath } from "../../routes.ts";
import { chipLabel, chipTitle } from "../assignments/jobs.ts";
import { useAssignmentMarkers } from "../assignments/markers.ts";
import { useSession } from "../auth/session.tsx";
import { AUTO_MARK_TEXT, AUTO_MARK_TITLE } from "./autoLabels.ts";
import type { ListState } from "./data.ts";
import { useMailboxId, useReadOnlyMailbox } from "./mailbox.tsx";
import { snoozeTime } from "./snooze.ts";
import { isUserLabelId } from "./views.ts";

interface ThreadListProps {
	view: MailView;
	title: string;
	list: ListState;
	myAddress: string;
	labelsById: ReadonlyMap<string, Label>;
	selected: ReadonlySet<string>;
	cursor: number;
	/** Grows each time a j or k key moves the cursor. The row at the cursor then gets the focus. */
	focusToken: number;
	onToggleSelect: (threadId: string) => void;
	onToggleStar: (thread: ThreadSummary) => void;
	/** The sign-in code button of a row: copy the code, then archive the thread. */
	onUseCode: (thread: ThreadSummary) => void;
	/** A row link got the focus, for example from Tab. The cursor moves to it. */
	onFocusRow: (index: number) => void;
	onLoadOlder: () => void;
	onRetry: () => void;
}

export function ThreadList(props: ThreadListProps) {
	const { list, view } = props;
	const mailboxId = useMailboxId();
	const owner = mailboxKindOf(mailboxId);
	const selfId = useSession().whoami.principal.id;
	// The "Assigned" chip of each thread that has an open job. Each reader of the mailbox sees it.
	const markers = useAssignmentMarkers(
		"mail_thread",
		mailboxId ?? selfId,
		list.status === "ready" ? list.threads.map((thread) => thread.id) : [],
	);

	if (list.status === "loading") {
		return (
			<div className="list-state mail-state" aria-live="polite">
				<span className="spinner" aria-hidden="true" />
				Loading conversations…
			</div>
		);
	}
	if (list.status === "error") {
		return (
			<div className="list-state mail-state" role="alert">
				<span className="mail-state-icon">
					<Icon name="warning" size={22} />
				</span>
				<p className="mail-state-title">The conversations did not load.</p>
				<p className="mail-state-text">{list.error}</p>
				<button type="button" className="button" onClick={props.onRetry}>
					Try again
				</button>
			</div>
		);
	}
	if (list.threads.length === 0) {
		return (
			<div className="list-state mail-state">
				<span className="mail-state-icon">
					<Icon name={view.kind === "search" ? "search" : "inbox"} size={22} />
				</span>
				<p className="mail-state-text">{emptyText(view, props.title, owner)}</p>
			</div>
		);
	}

	return (
		<>
			<ul className="thread-list" aria-label={props.title}>
				{list.threads.map((thread, index) => (
					<ThreadRow
						key={thread.id}
						thread={thread}
						view={view}
						myAddress={props.myAddress}
						labelsById={props.labelsById}
						selected={props.selected.has(thread.id)}
						isCursor={index === props.cursor}
						focusToken={props.focusToken}
						onToggleSelect={props.onToggleSelect}
						onToggleStar={props.onToggleStar}
						onUseCode={props.onUseCode}
						onFocus={() => props.onFocusRow(index)}
						marker={markers.get(thread.id) ?? null}
					/>
				))}
			</ul>
			<div className="list-footer">
				{list.nextCursor !== null && (
					<button type="button" className="button" onClick={props.onLoadOlder} disabled={list.loadingOlder}>
						{list.loadingOlder ? "Loading…" : "Older"}
					</button>
				)}
				<span className="muted">
					{list.threads.length} {list.threads.length === 1 ? "conversation" : "conversations"}
					{list.nextCursor !== null ? " shown" : ""}
				</span>
			</div>
		</>
	);
}

function emptyText(view: MailView, title: string, owner: ReturnType<typeof mailboxKindOf>): string {
	if (view.kind === "search") return `No conversations match “${view.query}”.`;
	if (view.kind === "system" && view.view === "snoozed") {
		return "No conversation is snoozed. Snooze a conversation to take it out of the inbox until a time that you pick.";
	}
	if (view.kind === "system" && view.view === "inbox") {
		if (owner === "team") return "The inbox of this team mailbox is empty.";
		if (owner === "delegated") return "The inbox of this mailbox is empty.";
		return owner === "agent" ? "The inbox of this agent is empty." : "Your inbox is empty.";
	}
	return `No conversations in ${title}.`;
}

interface ThreadRowProps {
	thread: ThreadSummary;
	view: MailView;
	myAddress: string;
	labelsById: ReadonlyMap<string, Label>;
	selected: boolean;
	isCursor: boolean;
	focusToken: number;
	onToggleSelect: (threadId: string) => void;
	onToggleStar: (thread: ThreadSummary) => void;
	onUseCode: (thread: ThreadSummary) => void;
	onFocus: () => void;
	/** The open job of the thread, or null. */
	marker: AssignmentMarker | null;
}

function ThreadRow({
	thread,
	view,
	myAddress,
	labelsById,
	selected,
	isCursor,
	focusToken,
	onToggleSelect,
	onToggleStar,
	onUseCode,
	onFocus,
	marker,
}: ThreadRowProps) {
	const linkRef = useRef<HTMLAnchorElement>(null);
	const mailboxId = useMailboxId();
	const readOnly = useReadOnlyMailbox();
	const subject = thread.subject.trim() || "(no subject)";
	// Important comes first: it goes together with the other labels, and it is the label that a person looks for.
	const userLabels = [
		...(thread.label_ids.includes("IMPORTANT") ? [{ id: "IMPORTANT", name: "Important" }] : []),
		...thread.label_ids.filter(isUserLabelId).flatMap((id) => {
			const label = labelsById.get(id);
			return label ? [label] : [];
		}),
	];

	useEffect(() => {
		if (isCursor && focusToken > 0) linkRef.current?.focus();
	}, [isCursor, focusToken]);

	const classes = ["thread-row"];
	if (thread.unread) classes.push("thread-unread");
	if (selected) classes.push("thread-selected");
	if (isCursor) classes.push("thread-cursor");
	// The server stops sending a code at expires_at. A list that has not reloaded since then hides it too.
	const code = thread.signin_code && Date.parse(thread.signin_code.expires_at) > Date.now() ? thread.signin_code : null;
	// A reader of the mailbox can copy the code, but not archive the thread.
	const archives = !readOnly && thread.label_ids.includes("INBOX");

	return (
		<li className={readOnly ? `${classes.join(" ")} thread-row-read-only` : classes.join(" ")}>
			{readOnly ? (
				// The star shows the state of the agent's mail. A reader cannot change it.
				<span
					className={thread.starred ? "star star-static star-on" : "star star-static"}
					title={thread.starred ? "Starred" : "Not starred"}
				>
					<Icon name="star" size={18} filled={thread.starred} />
					{thread.starred && <span className="visually-hidden">Starred, </span>}
				</span>
			) : (
				<>
					{/* The label is the touch target of the box: 44px on a touch screen. */}
					<label className="thread-check">
						<input
							type="checkbox"
							className="checkbox"
							checked={selected}
							onChange={() => onToggleSelect(thread.id)}
							aria-label={`Select: ${subject}`}
						/>
					</label>
					<button
						type="button"
						className={
							thread.starred ? "icon-button icon-button-small star star-on" : "icon-button icon-button-small star"
						}
						aria-label="Star"
						aria-pressed={thread.starred}
						title={thread.starred ? "Starred" : "Not starred"}
						onClick={() => onToggleStar(thread)}
					>
						<Icon name="star" size={18} filled={thread.starred} />
					</button>
				</>
			)}
			<Link ref={linkRef} to={threadPath(view, thread.id, mailboxId)} className="thread-link" onFocus={onFocus}>
				<span className="thread-from">
					{thread.unread && <span className="visually-hidden">Unread, </span>}
					<span className="thread-from-names">{participantsLabel(thread.participants, myAddress)}</span>
					{thread.message_count > 1 && <span className="thread-count">{thread.message_count}</span>}
				</span>
				<span className="thread-main">
					<span className="thread-subject">{subject}</span>
					{thread.snippet && (
						<>
							<span className="thread-dash"> – </span>
							<span className="thread-snippet">{thread.snippet}</span>
						</>
					)}
				</span>
				<span className="thread-meta">
					{marker && (
						<span
							className="thread-label thread-job"
							title={chipTitle(marker.assignee.display_name, marker.assigned_by.display_name)}
						>
							<Icon name="bot" size={11} />
							Assigned
							<span className="visually-hidden">
								{chipLabel(marker.assignee.display_name, marker.assigned_by.display_name)},{" "}
							</span>
						</span>
					)}
					{userLabels.length > 0 && (
						<span className="thread-labels">
							<span className="visually-hidden">Labels: </span>
							{userLabels.slice(0, 2).map((label) => {
								const auto = thread.auto_label_ids.includes(label.id);
								return (
									<span
										key={label.id}
										className={auto ? "thread-label thread-label-auto" : "thread-label"}
										title={auto ? `${label.name} – ${AUTO_MARK_TITLE}` : label.name}
									>
										{auto && <Icon name="sparks" size={11} className="auto-mark" />}
										{label.name}
										{auto && <span className="visually-hidden">{AUTO_MARK_TEXT}</span>}
									</span>
								);
							})}
							{userLabels.length > 2 && (
								<span
									className="thread-label"
									title={userLabels
										.slice(2)
										.map((label) => label.name)
										.join(", ")}
								>
									<span className="visually-hidden">and </span>+{userLabels.length - 2}
									<span className="visually-hidden"> more</span>
								</span>
							)}
						</span>
					)}
					{thread.snoozed_until !== null && (
						<span className="thread-label thread-snooze" title={`Snoozed until ${snoozeTime(thread.snoozed_until)}`}>
							<Icon name="clock" size={11} />
							<span className="visually-hidden">Snoozed until {snoozeTime(thread.snoozed_until)}, </span>
							{/* A narrow row shows the clock only. */}
							<span className="thread-snooze-time" aria-hidden="true">
								{snoozeTime(thread.snoozed_until)}
							</span>
						</span>
					)}
					{thread.has_attachments && (
						<span className="thread-attachment" title="Has attachments">
							<Icon name="paperclip" size={16} />
							<span className="visually-hidden">Has attachments, </span>
						</span>
					)}
					<time className="thread-date" dateTime={thread.last_message_at}>
						{shortDate(thread.last_message_at)}
					</time>
				</span>
			</Link>
			{code && (
				// A sibling of the link: a button cannot go inside a link. The code is text of the message.
				<button
					type="button"
					className="button button-small thread-code"
					title={archives ? "Copy the code and archive" : "Copy the code"}
					aria-label={`${archives ? `Copy the sign-in code ${code.code} and archive` : `Copy the sign-in code ${code.code}`}: ${subject}`}
					onClick={() => onUseCode(thread)}
				>
					<Icon name="copy" size={14} />
					<span className="thread-code-value">{code.code}</span>
				</button>
			)}
		</li>
	);
}

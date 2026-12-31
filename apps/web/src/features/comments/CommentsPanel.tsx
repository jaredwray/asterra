import "./comments.css";
import type { Actor, Comment, CommentThread, DriveItem } from "@asterra/contracts";
import { type RefObject, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { ConfirmDialog } from "../../lib/ConfirmDialog.tsx";
import { fullDate, initials, plural, shortDate } from "../../lib/format.ts";
import { Icon } from "../../lib/icons.tsx";
import { useToast } from "../../lib/toast.tsx";
import { Menu, type MenuItem } from "../drive/Menu.tsx";
import { canShare, spaceInput } from "../drive/model.ts";
import { CommentBox } from "./CommentBox.tsx";
import { canDelete, cellText, commentParts, quoteText, threadsOf } from "./commentsModel.ts";
import { type CommentDraft, NewComment, type NewCommentInput } from "./NewComment.tsx";
import { SuggestedChange, SuggestionEnd } from "./SuggestionPart.tsx";

type State = CommentThread["state"];

export interface NewCommentResult {
	/** The mentioned principals that cannot read the comment. */
	withoutAccess: Actor[];
	/** False when the person cancelled the comment before the answer came. */
	shows: boolean;
}

export interface CommentsPanelProps {
	item: DriveItem;
	ownId: string;
	/** The threads of a sheet are in the order of the panel. Those of a doc have their order from their places. */
	threads: readonly CommentThread[];
	/** The thread that the person reads. */
	activeId: string | null;
	/** Shows a thread as the active one. With `show`, the doc or the sheet scrolls to its place. */
	onActivate: (threadId: string | null, show: boolean) => void;
	/** The open suggestions that nobody can accept, because the text changed. A sheet has none. */
	stale?: readonly string[];
	/** True when the person can change the doc, and accept a suggestion. */
	canEdit?: boolean;
	/** The new comment: the text or the cell that it is about, or null for the full doc. Undefined when there is none. */
	draft: CommentDraft | null | undefined;
	onStart: () => void;
	onCancel: () => void;
	/** Sends the new comment. Returns the mentioned principals that cannot read it. */
	onCreate: (input: NewCommentInput) => Promise<NewCommentResult>;
	/** Reads the threads again. */
	onChanged: () => void;
	onClose: () => void;
	/** False after a click on the text of a thread: the person can type in that text. The default is true. */
	takesFocus?: boolean;
	/** The button that opened the panel. It gets the focus after the close. */
	openerRef: RefObject<HTMLElement | null>;
}

/** The panel with the comment threads of a doc or a sheet: next to the text or the cells, or a sheet at the bottom on a phone. */
export function CommentsPanel(props: CommentsPanelProps) {
	const { item, ownId, threads, activeId, onActivate, draft, onStart, onCancel, onCreate, onChanged, onClose } = props;
	const toast = useToast();
	const [tab, setTab] = useState<State>("open");
	const [withoutAccess, setWithoutAccess] = useState<Actor[]>([]);
	const panelRef = useRef<HTMLElement>(null);
	/** True after a delete, until the list has no deleted item. The dialog gives the focus to a button that goes away. */
	const deletedRef = useRef(false);
	const { openerRef } = props;
	const shown = threadsOf(threads, tab);
	const active = threads.find((thread) => thread.id === activeId);
	const at = { ...spaceInput(item.space_id, ownId), item_id: item.id };
	const kind = item.kind === "sheet" ? "sheet" : "doc";

	// The panel takes the focus when it opens, and gives it back. A box for a new comment takes the focus itself.
	const { takesFocus = true } = props;
	// biome-ignore lint/correctness/useExhaustiveDependencies: the effect is for the start of the panel only.
	useEffect(() => {
		const panel = panelRef.current;
		const opener = openerRef.current;
		if (takesFocus && panel && !panel.contains(document.activeElement)) panel.focus();
		return () => {
			if (!document.activeElement || document.activeElement === document.body) opener?.focus();
		};
	}, [openerRef]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: the effect is for the new list.
	useEffect(() => {
		if (!deletedRef.current) return;
		deletedRef.current = false;
		if (document.activeElement === document.body) panelRef.current?.focus();
	}, [threads]);

	// A thread that somebody opens from the text or from a link can be in the other tab.
	const activeState = active?.state;
	useEffect(() => {
		if (activeId !== null && activeState) setTab(activeState);
	}, [activeId, activeState]);

	useEffect(() => {
		if (activeId === null) return;
		panelRef.current?.querySelector(`[data-thread="${CSS.escape(activeId)}"]`)?.scrollIntoView({ block: "nearest" });
	}, [activeId]);

	async function setState(thread: CommentThread, state: State) {
		try {
			await api.call("comments.set_state", { ...at, thread_id: thread.id, state });
			onActivate(null, false);
			onChanged();
			// The thread goes to the other tab, and its button with it.
			panelRef.current?.focus();
			toast({ message: state === "resolved" ? "The thread is resolved." : "The thread is open again." });
		} catch (caught) {
			toast({ message: errorMessage(caught), tone: "error" });
		}
	}

	/** Accepts or rejects a suggestion. The change of the text comes to the editor as a change of somebody else. */
	async function endSuggestion(thread: CommentThread, result: "accept" | "reject") {
		const ended = { ...at, thread_id: thread.id };
		try {
			// One key for one thread, so a second try after a lost answer is not a conflict.
			if (result === "accept") await api.call("comments.accept", { ...ended, idempotency_key: `accept:${thread.id}` });
			else await api.call("comments.reject", ended);
			onActivate(null, false);
			// The thread goes to the other tab, and its button with it.
			panelRef.current?.focus();
			toast({ message: result === "accept" ? "The doc has the new text." : "The suggestion is rejected." });
		} catch (caught) {
			toast({ message: errorMessage(caught), tone: "error" });
		}
		// Also after a conflict: somebody else can have ended the suggestion.
		onChanged();
	}

	async function giveAccess() {
		try {
			for (const actor of withoutAccess) {
				await api.call("drive.share_item", { ...at, principal_id: actor.principal_id, role: "commenter" });
			}
			setWithoutAccess([]);
			toast({ message: `They can comment on the ${kind} now. Mention them again to send a notification.` });
		} catch (caught) {
			toast({ message: errorMessage(caught), tone: "error" });
		}
	}

	const count = (state: State) => threads.filter((thread) => thread.state === state).length;

	return (
		<aside
			ref={panelRef}
			className="comments-panel"
			aria-label="Comments"
			tabIndex={-1}
			onKeyDown={(event) => {
				if (event.key === "Escape" && !event.defaultPrevented) onClose();
			}}
		>
			<header className="comments-header">
				<h2 className="comments-title">Comments</h2>
				<button type="button" className="button button-small" onClick={onStart}>
					<Icon name="plus" size={16} />
					New comment
				</button>
				<button type="button" className="icon-button" aria-label="Close comments" onClick={onClose}>
					<Icon name="close" size={18} />
				</button>
			</header>
			<fieldset className="comments-tabs">
				<legend className="visually-hidden">Threads to show</legend>
				{(["open", "resolved"] as const).map((state) => (
					<button
						key={state}
						type="button"
						className="comments-tab"
						aria-pressed={tab === state}
						onClick={() => setTab(state)}
					>
						{state === "open" ? "Open" : "Resolved"} <span className="comments-count">{count(state)}</span>
					</button>
				))}
			</fieldset>
			<div className="comments-body">
				{withoutAccess.length > 0 && (
					<div className="comments-access" role="status">
						<p>
							{withoutAccess.map((actor) => actor.display_name).join(", ")} cannot see the comments of this {kind}, and
							got no notification.
						</p>
						<div className="comment-box-actions">
							<button type="button" className="button button-small" onClick={() => setWithoutAccess([])}>
								Close
							</button>
							{canShare(item) && (
								<button type="button" className="button button-small button-primary" onClick={() => void giveAccess()}>
									Let them comment
								</button>
							)}
						</div>
					</div>
				)}
				{draft !== undefined && (
					<NewComment
						// A different text or cell starts the box again, and keeps nothing of the old one.
						key={draft?.quote ?? ""}
						kind={kind}
						draft={draft}
						ownId={ownId}
						onCreate={async (input) => {
							const { withoutAccess: actors, shows } = await onCreate(input);
							setWithoutAccess(actors);
							if (!shows) return;
							setTab("open");
							panelRef.current?.focus();
						}}
						onCancel={() => {
							onCancel();
							panelRef.current?.focus();
						}}
					/>
				)}
				{shown.length === 0 && draft === undefined && (
					<p className="comments-empty">
						{tab === "open"
							? `No open comments. Select a ${kind === "doc" ? "text in the doc" : "cell"} to comment on it, or start a comment about the full ${kind}.`
							: "No resolved comments."}
					</p>
				)}
				<ul className="comments-list">
					{shown.map((thread) => (
						<li key={thread.id}>
							<Thread
								thread={thread}
								kind={kind}
								document={at}
								ownId={ownId}
								manages={canShare(item)}
								active={thread.id === activeId}
								onActivate={(show) => onActivate(thread.id, show)}
								onSetState={(state) => void setState(thread, state)}
								stale={props.stale?.includes(thread.id) ?? false}
								canEdit={props.canEdit ?? false}
								onEnd={(result) => endSuggestion(thread, result)}
								onSent={(actors) => {
									setWithoutAccess(actors);
									onChanged();
								}}
								onDeleted={() => {
									deletedRef.current = true;
									onChanged();
									panelRef.current?.focus();
								}}
							/>
						</li>
					))}
				</ul>
			</div>
		</aside>
	);
}

interface ThreadProps {
	thread: CommentThread;
	kind: "doc" | "sheet";
	document: { space_id?: string; item_id: string };
	ownId: string;
	/** True for the owner of the document and for a manager of its shared drive. */
	manages: boolean;
	active: boolean;
	onActivate: (show: boolean) => void;
	onSetState: (state: State) => void;
	stale: boolean;
	canEdit: boolean;
	onEnd: (result: "accept" | "reject") => Promise<void>;
	onSent: (withoutAccess: Actor[]) => void;
	onDeleted: () => void;
}

function Thread(props: ThreadProps) {
	const { thread, kind, document: place, ownId, manages, active, onActivate, onSetState, onSent, onDeleted } = props;
	const { suggestion } = thread;
	const title = suggestion
		? suggestion.replace === ""
			? "Suggests to delete this text"
			: "Suggests a change"
		: thread.cell
			? cellText(thread.cell.cell, thread.cell.tab_name)
			: quoteText(thread);
	const [replying, setReplying] = useState(false);
	/** The comment that the person changes. */
	const [editing, setEditing] = useState<string | null>(null);
	/** The comment to delete, or the full thread. */
	const [deleting, setDeleting] = useState<Comment | "thread" | null>(null);
	/** One key for one text, so a second try after a lost answer adds no second reply. */
	const attempt = useRef<{ text: string; key: string } | null>(null);
	const replyRef = useRef<HTMLButtonElement>(null);
	const at = { ...place, thread_id: thread.id };
	const first = thread.comments[0];
	const open = thread.state === "open";

	/** The button comes back in the next render. */
	const focusReply = () => requestAnimationFrame(() => replyRef.current?.focus());

	function closeReply() {
		setReplying(false);
		focusReply();
	}

	function closeEdit() {
		setEditing(null);
		focusReply();
	}

	async function reply(text: string) {
		if (attempt.current?.text !== text) attempt.current = { text, key: crypto.randomUUID() };
		const sent = attempt.current;
		const { without_access } = await api.call("comments.reply", { ...at, text, idempotency_key: sent.key });
		if (attempt.current === sent) attempt.current = null;
		onSent(without_access);
	}

	async function edit(comment: Comment, text: string) {
		const { without_access } = await api.call("comments.update", { ...at, comment_id: comment.id, text });
		onSent(without_access);
	}

	const threadItems: MenuItem[] = canDelete(thread.comments, ownId, manages)
		? [{ key: "delete", label: "Delete thread", icon: "trash", danger: true, onSelect: () => setDeleting("thread") }]
		: [];

	function itemsOf(comment: Comment): MenuItem[] {
		const own = comment.author.principal_id === ownId;
		return [
			...(own ? [{ key: "edit", label: "Edit", icon: "pencil" as const, onSelect: () => setEditing(comment.id) }] : []),
			...(own || manages
				? [
						{
							key: "delete",
							label: "Delete comment",
							icon: "trash" as const,
							danger: true,
							onSelect: () => setDeleting(comment),
						},
					]
				: []),
		];
	}

	return (
		<article
			className={active ? "comment-thread comment-thread-active" : "comment-thread"}
			data-thread={thread.id}
			aria-label={`Thread by ${first?.author.display_name ?? "somebody"}, ${plural(thread.comments.length, "comment")}`}
			aria-current={active ? "true" : undefined}
		>
			<div className="comment-thread-head">
				{thread.quote === null && thread.cell === null ? (
					<p className="comment-about">About the full {kind}</p>
				) : thread.place || thread.cell?.tab_exists ? (
					<button
						type="button"
						className="comment-quote"
						title={`Show in the ${kind}`}
						onClick={() => onActivate(true)}
					>
						{title}
					</button>
				) : (
					<p className="comment-quote comment-quote-gone">
						{title}
						<span className="comment-gone">
							{kind === "doc" ? "This text is not in the doc now." : "This tab is not in the sheet now."}
						</span>
					</p>
				)}
				{!suggestion && (
					<button
						type="button"
						className="icon-button icon-button-small"
						aria-label={open ? "Resolve" : "Open again"}
						title={open ? "Resolve" : "Open again"}
						onClick={() => onSetState(open ? "resolved" : "open")}
					>
						<Icon name={open ? "check" : "undo"} size={18} />
					</button>
				)}
				{threadItems.length > 0 && (
					<Menu label="More actions for the thread" className="icon-button icon-button-small" items={threadItems}>
						<Icon name="more" size={18} />
					</Menu>
				)}
			</div>
			{suggestion && <SuggestedChange thread={thread} replace={suggestion.replace} />}
			<ol className="comment-list">
				{thread.comments.map((comment) => (
					<li key={comment.id} className="comment">
						<span className="comment-avatar" aria-hidden="true">
							{initials(comment.author.display_name)}
						</span>
						<div className="comment-main">
							<p className="comment-meta">
								<span className="comment-author">{comment.author.display_name}</span>
								{comment.author.kind === "agent" && <span className="kind kind-agent">agent</span>}
								<time dateTime={comment.created_at} title={fullDate(comment.created_at)}>
									{shortDate(comment.created_at)}
								</time>
								{comment.updated_at && <span title={fullDate(comment.updated_at)}>edited</span>}
							</p>
							{editing === comment.id ? (
								<CommentBox
									label="Text of your comment"
									submitLabel="Save"
									initial={comment.text}
									ownId={ownId}
									onSubmit={(text) => edit(comment, text)}
									onSent={closeEdit}
									onCancel={closeEdit}
								/>
							) : (
								comment.text !== "" && (
									<p className="comment-text">
										<CommentText comment={comment} />
									</p>
								)
							)}
						</div>
						{editing !== comment.id && itemsOf(comment).length > 0 && (
							<Menu
								label={`More actions for the comment by ${comment.author.display_name}`}
								className="icon-button icon-button-small comment-menu"
								items={itemsOf(comment)}
							>
								<Icon name="more" size={18} />
							</Menu>
						)}
					</li>
				))}
			</ol>
			{!open && !suggestion && thread.state_by && (
				<p className="comment-about">Resolved by {thread.state_by.display_name}</p>
			)}
			{suggestion && (
				<SuggestionEnd
					thread={thread}
					suggestion={suggestion}
					stale={props.stale}
					canAccept={props.canEdit}
					canReject={props.canEdit || suggestion.author.principal_id === ownId}
					onEnd={props.onEnd}
				/>
			)}
			{replying ? (
				<CommentBox
					label="Your reply"
					submitLabel="Reply"
					ownId={ownId}
					onSubmit={reply}
					onSent={closeReply}
					onCancel={closeReply}
				/>
			) : (
				<button
					ref={replyRef}
					type="button"
					className="button button-small comment-reply"
					onClick={() => {
						setReplying(true);
						onActivate(false);
					}}
				>
					Reply
				</button>
			)}
			{deleting !== null && (
				<ConfirmDialog
					title={deleting === "thread" ? "Delete the thread?" : "Delete the comment?"}
					confirmLabel="Delete"
					danger
					onConfirm={async () => {
						await api.call("comments.delete", {
							...at,
							...(deleting === "thread" ? {} : { comment_id: deleting.id }),
						});
						onDeleted();
					}}
					onClose={() => setDeleting(null)}
				>
					<p>
						{deleting === "thread" || thread.comments.length === 1
							? "This deletes the thread with all its comments. Nobody can get it back. To close a discussion, resolve the thread."
							: "Nobody can get the comment back."}
					</p>
				</ConfirmDialog>
			)}
		</article>
	);
}

/** The text of a comment. It is plain text: only a web address becomes a link. */
function CommentText({ comment }: { comment: Comment }) {
	return commentParts(comment).map(({ kind, text }, index) => {
		// The same text always gives the same parts.
		const key = `${index}`;
		if (kind === "link") {
			return (
				<a key={key} href={text} target="_blank" rel="noopener noreferrer">
					{text}
				</a>
			);
		}
		return kind === "mention" ? (
			<span key={key} className="comment-mention">
				{text}
			</span>
		) : (
			text
		);
	});
}

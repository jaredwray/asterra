import "../chat/chat.css";
import type { ChatBody, ChatMessage, Principal } from "@asterra/contracts";
import { type MouseEvent, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { setAccount } from "../../lib/account.ts";
import { api, errorMessage } from "../../lib/api.ts";
import { ConfirmDialog } from "../../lib/ConfirmDialog.tsx";
import { Icon } from "../../lib/icons.tsx";
import { actorKind } from "../../lib/principalKind.ts";
import { useToast } from "../../lib/toast.tsx";
import { chatPath } from "../../routes.ts";
import { ChatComposer, type ChatComposerHandle } from "../chat/ChatComposer.tsx";
import { bodyText } from "../chat/composerSchema.ts";
import { useOutbox, usePageVisible, useRoom } from "../chat/data.ts";
import { MessageItem } from "../chat/MessageItem.tsx";
import { canMentionGroups, type MentionContext, type MentionDirectory } from "../chat/mentions.ts";
import { chatRows, startsGroup } from "../chat/model.ts";
import { createSendSettler } from "../chat/settle.ts";
import { PeopleProvider, usePeopleDirectory, usePeopleStore, useWantPeople } from "../chat/usePeople.ts";

// The chat of a call: the messages of the chat room of the meeting, beside the participants. The room is a normal
// chat room (`chat.open_meeting_room`), so the messages stay after the call and show in Chat too. This chunk loads
// only for a member of the organization: a guest has no chat.

export interface CallChatProps {
	code: string;
	/** The room of the call state, or null before somebody opens the chat. */
	roomId: string | null;
	/** True while the panel shows. The panel stays mounted while it is closed, to count the new messages. */
	open: boolean;
	/** Gets the number of new messages of other people that the person did not see. */
	onUnread(count: number): void;
	onClose(): void;
}

type Opened = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; roomId: string };

/**
 * Opens the room of the meeting, and makes the person a member of it. The page of a meeting is outside the
 * signed-in app, so this sets the signed-in person: the chat outbox sends only for that person.
 */
export function CallChat(props: CallChatProps) {
	const { code, roomId, open } = props;
	const [principal, setPrincipal] = useState<Principal | null>(null);
	const [opened, setOpened] = useState<Opened>({ status: "loading" });
	const [attempt, setAttempt] = useState(0);
	const people = usePeopleStore();
	const directory = usePeopleDirectory(people);

	// The call state names the room after the first open. A room id that this page did not open opens the room:
	// that adds the person who joined the call after the first open. The first open of this page gets its own
	// room id back from the call state, and that id needs no second open.
	const openedRoom = useRef<string | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new room id or a new attempt opens the room again.
	useEffect(() => {
		if (roomId !== null && openedRoom.current === roomId) return;
		let stopped = false;
		setOpened((current) => (current.status === "ready" ? current : { status: "loading" }));
		(async () => {
			const { principal: own } = await api.call("account.whoami");
			if (stopped) return;
			setAccount(own.id);
			setPrincipal(own);
			const { room } = await api.call("chat.open_meeting_room", { code });
			if (stopped) return;
			openedRoom.current = room.id;
			setOpened({ status: "ready", roomId: room.id });
		})().catch((caught: unknown) => {
			// A failure of a later open does not remove the room that the panel shows.
			if (stopped) return;
			setOpened((current) =>
				current.status === "ready" ? current : { status: "error", message: errorMessage(caught) },
			);
		});
		return () => {
			stopped = true;
		};
	}, [code, roomId, attempt]);

	return (
		<aside className="meet-chat-panel" aria-label="In-call messages" hidden={!open}>
			<header className="meet-chat-header">
				<h2 className="meet-panel-title">In-call messages</h2>
				{opened.status === "ready" && (
					<a className="meet-chat-open" href={chatPath(opened.roomId)} target="_blank" rel="noopener">
						Open in Chat
					</a>
				)}
				<button
					type="button"
					className="icon-button icon-button-small"
					aria-label="Close in-call messages"
					title="Close"
					onClick={props.onClose}
				>
					<Icon name="close" size={16} />
				</button>
			</header>
			{opened.status === "loading" && (
				<p className="meet-chat-note" role="status">
					Opening the chat…
				</p>
			)}
			{opened.status === "error" && (
				<div className="meet-chat-note" role="alert">
					<p>{opened.message}</p>
					<button type="button" className="button button-small" onClick={() => setAttempt((n) => n + 1)}>
						Try again
					</button>
				</div>
			)}
			{opened.status === "ready" && principal && (
				<PeopleProvider value={people}>
					<CallChatRoom
						key={opened.roomId}
						roomId={opened.roomId}
						principal={principal}
						directory={directory}
						open={open}
						onUnread={props.onUnread}
					/>
				</PeopleProvider>
			)}
		</aside>
	);
}

interface CallChatRoomProps {
	roomId: string;
	principal: Principal;
	directory: MentionDirectory;
	open: boolean;
	onUnread(count: number): void;
}

/** The messages and the box of the room. It is a small copy of the room view of Chat, without threads and files. */
function CallChatRoom({ roomId, principal, directory, open, onUnread }: CallChatRoomProps) {
	const ownId = principal.id;
	const toast = useToast();
	const fail = useCallback((caught: unknown) => toast({ message: errorMessage(caught), tone: "error" }), [toast]);
	const reloadRef = useRef<() => void>(() => {});
	const onChanges = useRef<(messages: readonly ChatMessage[]) => void>(() => {});
	const view = useRoom(
		roomId,
		{ version: null, tick: 0 },
		useCallback(() => reloadRef.current(), []),
		useCallback((messages: readonly ChatMessage[]) => onChanges.current(messages), []),
	);
	reloadRef.current = () => void view.reload();
	const outbox = useOutbox(roomId, ownId, (message) => view.apply(message));
	const visible = usePageVisible();
	const [draft, setDraft] = useState<ChatBody | null>(null);
	const [deleting, setDeleting] = useState<ChatMessage | null>(null);
	const composer = useRef<ChatComposerHandle>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const stick = useRef(true);
	const draftId = useId();

	const own = useMemo(
		() => ({ principal_id: ownId, kind: actorKind(principal.kind), display_name: principal.display_name }),
		[ownId, principal.kind, principal.display_name],
	);
	const messages = view.messages;
	const members = view.members;
	const wantPeople = useWantPeople();
	useEffect(() => {
		wantPeople({ ids: members.map((member) => member.principal_id) });
	}, [wantPeople, members]);
	const role = view.room?.role ?? null;
	const mentions = useMemo<MentionContext>(
		() => ({
			directory,
			memberIds: new Set(members.map((member) => member.principal_id)),
			ownId,
			groups: canMentionGroups(role, members.length),
		}),
		[directory, members, ownId, role],
	);
	const rows = useMemo(
		() => chatRows(messages, outbox.state, own, roomId, new Map()),
		[messages, outbox.state, own, roomId],
	);

	// A send whose answer failed after the room stored the message settles with the stored message (`settle.ts`).
	const settler = useMemo(
		() => createSendSettler({ own, state: outbox.getState, settle: outbox.settle, onSettled: () => {} }),
		[own, outbox.getState, outbox.settle],
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a change of the outbox can make a send settle.
	useLayoutEffect(() => {
		settler.check(messages);
	}, [messages, outbox.state, settler]);
	onChanges.current = (incoming) => settler.fromRoom(incoming);

	// The new messages: the messages of other people after the read marker. The person reads them while the panel
	// shows and the tab shows. The marker never goes back.
	const [seenSeq, setSeenSeq] = useState<number | null>(null);
	const loadedSeq = view.status === "ready" && view.fresh ? (view.room?.last_read_seq ?? 0) : null;
	useEffect(() => {
		if (loadedSeq !== null) setSeenSeq((current) => (current === null ? loadedSeq : Math.max(current, loadedSeq)));
	}, [loadedSeq]);
	const last = messages[messages.length - 1];
	const looking = open && visible && view.status === "ready" && !view.hasNewer;
	const lastSeq = last?.seq ?? 0;
	useEffect(() => {
		if (!looking || seenSeq === null || lastSeq <= seenSeq) return;
		setSeenSeq(lastSeq);
		const fromOther = messages.some((message) => message.seq > seenSeq && message.author.principal_id !== ownId);
		if (fromOther) api.call("chat.mark_read", { room_id: roomId, seq: lastSeq }).catch(() => {});
	}, [looking, seenSeq, lastSeq, messages, ownId, roomId]);
	const unread =
		seenSeq === null
			? 0
			: messages.filter((message) => message.seq > seenSeq && message.author.principal_id !== ownId && !message.deleted)
					.length;
	useEffect(() => onUnread(unread), [unread, onUnread]);
	useEffect(() => () => onUnread(0), [onUnread]);

	// The list stays at its end while the person is there, also when the panel opens again.
	// biome-ignore lint/correctness/useExhaustiveDependencies: new rows and a new open move the list.
	useLayoutEffect(() => {
		const list = scrollRef.current;
		if (list && stick.current) list.scrollTop = list.scrollHeight;
	}, [rows, open]);
	useEffect(() => {
		if (open) composer.current?.focus();
	}, [open]);

	function send() {
		const text = draft ? bodyText(draft) : "";
		if (!draft || text.trim() === "") return;
		stick.current = true;
		outbox.send(text, draft);
		setDraft(null);
		composer.current?.clear();
	}

	function react(id: string, emoji: string, add: boolean) {
		api
			.call(add ? "chat.add_reaction" : "chat.remove_reaction", { room_id: roomId, message_id: id, emoji })
			.then(({ message }) => view.apply(message), fail);
	}

	async function deleteMessage(id: string) {
		await api.call("chat.delete_message", { room_id: roomId, message_id: id });
		void view.sync();
	}

	// The page of a meeting has no router: a link of the app in a message (a profile, for example) opens in a new
	// tab, so the person stays in the call. A link that opens a new tab by itself, a download and a click with a
	// modifier key stay with the browser: the link keeps its `rel`.
	function keepCall(event: MouseEvent<HTMLDivElement>) {
		const link = (event.target as HTMLElement).closest("a[href]");
		if (!link || event.defaultPrevented || event.button !== 0) return;
		if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		if (link.getAttribute("target") === "_blank" || link.hasAttribute("download")) return;
		const href = link.getAttribute("href") ?? "";
		if (href.startsWith("#")) return;
		event.preventDefault();
		window.open(href, "_blank", "noopener");
	}

	if (view.status === "error") {
		return (
			<div className="meet-chat-note" role="alert">
				<p>{view.error}</p>
				<button type="button" className="button button-small" onClick={() => void view.reload()}>
					Try again
				</button>
			</div>
		);
	}

	const room = view.room;
	const readOnly = room !== null && (room.archived_at != null || room.can_post === false);
	return (
		<>
			<div
				className="chat-scroll meet-chat-scroll"
				ref={scrollRef}
				tabIndex={-1}
				onClickCapture={keepCall}
				onScroll={(event) => {
					const list = event.currentTarget;
					stick.current = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
				}}
			>
				{view.status !== "ready" ? (
					<p className="meet-chat-note" role="status">
						Loading the messages…
					</p>
				) : rows.length === 0 ? (
					<p className="meet-chat-note">
						Messages are for the members of the organization in the call. They stay in Chat after the call.
					</p>
				) : (
					<ol className="chat-messages" role="log" aria-label="In-call messages">
						{rows.map(({ key, message, pending }, index) => {
							const own = message.author.principal_id === ownId;
							return (
								<MessageItem
									key={key}
									rowKey={key}
									marked={false}
									onCopyLink={() => {}}
									message={message}
									pending={pending}
									mentions={mentions}
									head={startsGroup(rows[index - 1]?.message, message)}
									own={own}
									canDelete={own || room?.role === "owner"}
									editing={null}
									onEditStart={() => {}}
									onEditChange={() => {}}
									onEditRemoveFile={() => {}}
									onEditSave={() => {}}
									onEditCancel={() => {}}
									onDelete={() => setDeleting(message)}
									onShowEdits={null}
									onOpenThread={null}
									onRemovePreview={() => {}}
									onFocusBox={() => composer.current?.focus()}
									onMediaLoad={() => {}}
									onSendAgain={() => outbox.retry(key)}
									onSendCancel={() => outbox.discard(key)}
									ownId={ownId}
									quickEmoji={QUICK_EMOJI}
									onReact={(emoji, add) => react(message.id, emoji, add)}
									className="meet-chat-message"
									fullDates
								/>
							);
						})}
					</ol>
				)}
			</div>
			{readOnly ? (
				<p className="meet-chat-note" role="status">
					You can read this room, but you cannot post in it.
				</p>
			) : (
				<form
					className="chat-composer meet-chat-composer"
					onSubmit={(event) => {
						event.preventDefault();
						send();
					}}
				>
					<div className="chat-composer-box">
						<ChatComposer
							ref={composer}
							id={draftId}
							label="Send a message to everyone"
							placeholder="Send a message"
							initial={null}
							onChange={setDraft}
							onSubmit={send}
							mentions={mentions}
							placement="above"
						>
							<span className="chat-composer-actions">
								<button
									type="submit"
									className="chat-send"
									aria-label="Send the message"
									title="Send (Enter)"
									disabled={!draft || bodyText(draft).trim() === ""}
								>
									<Icon name="arrowUp" size={18} />
								</button>
							</span>
						</ChatComposer>
					</div>
				</form>
			)}
			{deleting && (
				<ConfirmDialog
					title="Delete this message?"
					confirmLabel="Delete"
					danger
					onClose={() => setDeleting(null)}
					onConfirm={async () => deleteMessage(deleting.id)}
				>
					<p>The text of the message is deleted for each member. This cannot be undone.</p>
				</ConfirmDialog>
			)}
		</>
	);
}

/** The quick reactions of a message in the call: the usual emoji, so the buttons are the same for each person. */
const QUICK_EMOJI = ["👍", "❤️", "😂", "🎉"] as const;

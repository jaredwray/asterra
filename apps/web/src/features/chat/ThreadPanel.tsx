import { ApiError, CHAT_LIMITS, type ChatBody, type ChatMessage, type ChatThreadFollow } from "@asterra/contracts";
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { accountChangeCount } from "../../lib/account.ts";
import { api, errorMessage } from "../../lib/api.ts";
import { ConfirmDialog } from "../../lib/ConfirmDialog.tsx";
import { plural } from "../../lib/format.ts";
import { Icon } from "../../lib/icons.tsx";
import { useService } from "../../lib/services.ts";
import { useToast } from "../../lib/toast.tsx";
import { chatPath } from "../../routes.ts";
import { isOrgAdmin, useSession } from "../auth/session.tsx";
import { canSendWith, filesNote } from "./attachments.ts";
import { ChatComposer, type ChatComposerHandle } from "./ChatComposer.tsx";
import { AttachButton, AttachmentChips } from "./ComposerFiles.tsx";
import { createCallLine, createToggleLine } from "./callLine.ts";
import { bodyText, sameInBox, textToBody } from "./composerSchema.ts";
import { type MessageWatch, newAttachments, useAttachments, usePageVisible } from "./data.ts";
import { createDraftStore, draftStorage, threadDraftKey } from "./drafts.ts";
import { EditHistoryDialog } from "./EditHistoryDialog.tsx";
import { useFileDrop } from "./fileDrop.ts";
import { countEmoji, frequentEmoji } from "./frequentEmoji.ts";
import { type Editing, editedBody, editSavable, MessageItem, startEditing } from "./MessageItem.tsx";
import type { MentionContext } from "./mentions.ts";
import { sameFileIds } from "./model.ts";
import {
	createFollowKeeper,
	createThreadView,
	type FollowKeeper,
	firstUnread,
	inThread,
	type ReplyAttempt,
	replyAttempt,
	type ThreadState,
	type ThreadView,
} from "./thread.ts";

type LoadState = { status: "loading" } | { status: "ready"; thread: ThreadState } | { status: "error"; error: string };

/** The distance from the end of the replies, in pixels, under which a new reply moves the list to its end. */
const STICK_PX = 80;
/** The distance from the top of the list, in pixels, under which a scroll reads the older replies. */
const OLDER_PX = 200;
/**
 * The most older pages that the view reads by itself when it opens, to get to the read marker. The unread
 * count of a thread stops at 100, so 4 pages of 50 replies cover the new replies with some own replies.
 */
const UNREAD_PAGES = 4;
/** The most older pages that the view reads to get to the reply of a link: 1,000 replies in pages of 50. */
const LINK_PAGES = 20;

/**
 * The view of one thread, beside the messages of the room: the message that starts it, its replies, and
 * a box for a reply. The socket of the room brings each change (`watch`), and `createThreadView` keeps
 * the thread: a change during the load, and the changes of a gap after a new connect, show too.
 *
 * The header has the follow of the person (`chat.follow_thread`). While the view shows and the page is
 * visible, the view moves the read marker of the thread to the newest reply (`chat.mark_thread_read`). A
 * "New" line marks the first reply that was new when the view opened.
 *
 * Each message has the actions of a message of the room (`MessageItem`): react, change, delete, and the
 * earlier versions. The view shows the answer of the room, and the socket brings the change to each other
 * view. A reply has no link to copy: no path opens a thread yet.
 */
export function ThreadPanel({
	roomId,
	roomTitle,
	parentId,
	focus = null,
	mentions,
	canDeleteAll,
	watch,
	onSentToRoom,
	onClose,
}: {
	roomId: string;
	roomTitle: string;
	parentId: string;
	/**
	 * The reply that a link points to, or null. The view goes to that reply and marks it. Each visit of a
	 * link is a new object, so the view goes to the reply again, also for the same seq.
	 */
	focus?: { seq: number } | null;
	mentions: MentionContext;
	/** True for an owner of the room, who can delete each message. */
	canDeleteAll: boolean;
	watch: (listener: (event: MessageWatch) => void) => () => void;
	/** Gets a reply that also went to the room, so the room list shows it at once. */
	onSentToRoom: (message: ChatMessage) => void;
	onClose: () => void;
}) {
	const [state, setState] = useState<LoadState>({ status: "loading" });
	const self = useSession().whoami.principal;
	const ownId = self.id;
	// The reply in the box stays after a close and a reload, in the store of the drafts of the rooms.
	const drafts = useMemo(() => createDraftStore(draftStorage(), ownId), [ownId]);
	const draftKey = threadDraftKey(roomId, parentId);
	const [draft, setDraft] = useState<ChatBody | null>(() => drafts.get(draftKey));
	/** The body in the box now, for the end of a send: text typed during the send stays. */
	const draftNow = useRef<ChatBody | null>(draft);
	const changeDraft = useCallback(
		(next: ChatBody | null) => {
			draftNow.current = next;
			setDraft(next);
			drafts.set(draftKey, next);
		},
		[drafts, draftKey],
	);
	const [alsoInRoom, setAlsoInRoom] = useState(false);
	const [sending, setSending] = useState(false);
	const [sendError, setSendError] = useState<string | null>(null);
	/** The last send that got no answer: a second send of the same reply posts it one time. */
	const lastAttempt = useRef<ReplyAttempt | null>(null);
	/**
	 * The files of the reply sends whose answer did not come: the room can have stored a reply with them. A
	 * later refusal, also of a send with a different key, never puts them in the trash.
	 */
	const uncertainFiles = useRef(new Set<string>());
	const composer = useRef<ChatComposerHandle>(null);
	const body = useRef<HTMLDivElement>(null);
	/** True when the list shows its end, or after an own send: the next reply then moves the list to its end. */
	const stick = useRef(true);
	const view = useRef<ThreadView | null>(null);
	const retry = useRef<HTMLButtonElement>(null);
	const boxId = useId();
	const headingId = useId();
	const readsEdits = isOrgAdmin(self);
	const visible = usePageVisible();
	/** The message in edit: its id, the body that the box started with, and the body in the box now. */
	const [editing, setEditing] = useState<Editing | null>(null);
	/** The reason of an edit, a reaction or a delete that the room refused. */
	const [actionError, setActionError] = useState<string | null>(null);
	const [dialog, setDialog] = useState<{ type: "delete" | "edits"; message: ChatMessage } | null>(null);
	// The emoji that the person uses most, as in the room. The list of the time that the view opened.
	const quickEmoji = useMemo(() => frequentEmoji(draftStorage(), ownId), [ownId]);
	/** The reaction calls of each "message id" and "emoji": see `createToggleLine`. */
	const reactions = useMemo(() => createToggleLine(), []);
	// The edits of one message go one at a time, in order, so the room gets the newest edit last.
	const editLine = useMemo(() => createCallLine(() => view.current !== null), []);
	const toast = useToast();
	// The files of the reply. They go away with the view: an upload that runs stops, and a file that is in
	// the drive goes to the trash, as for a reply that the person did not send. A file of a send never goes
	// to the trash (`take`): the room can have the reply, also when its answer did not arrive.
	const attachments = useMemo(() => newAttachments(roomId), [roomId]);
	const files = useAttachments(attachments);
	useEffect(
		() => () => {
			attachments.removeAll();
		},
		[attachments],
	);
	// The files of a message are in Drive.
	const drive = useService("drive");
	const addFiles = useCallback(
		(added: File[], folders: readonly string[] = []) => {
			if (folders.length > 0) {
				toast({ message: "A folder cannot go into a message. Drop the files that are in it.", tone: "error" });
			}
			if (drive) attachments.add(added);
			else
				toast({ message: "Drive is turned off for this organization, so a message cannot get files.", tone: "error" });
		},
		[attachments, toast, drive],
	);
	/** True while the person drags files over the view of the thread. */
	const dropping = useFileDrop("thread", addFiles);
	/** The state of the thread for the person, as the keeper has it. Null before the first read. */
	const [follow, setFollow] = useState<ChatThreadFollow | null>(null);
	/** Keeps the follow and the marker apart, so an older answer never hides an own change (`createFollowKeeper`). */
	const keeper = useRef<FollowKeeper | null>(null);
	const [followBusy, setFollowBusy] = useState(false);
	const [followError, setFollowError] = useState<string | null>(null);
	/**
	 * The seq of the first new reply when the view opened, for the "New" line. Undefined until the view has
	 * the replies after the marker of that time.
	 */
	const [newFrom, setNewFrom] = useState<number | null | undefined>(undefined);
	/** The read marker of the first state of the thread. The "New" line starts after it. */
	const openMarker = useRef<number | undefined>(undefined);
	/** The older pages that the view read by itself to get to the read marker (see `UNREAD_PAGES`). */
	const unreadPages = useRef(0);
	/** The reply that a link marked, or null. A new object for each visit, so the view scrolls to it each time. */
	const [marked, setMarked] = useState<{ seq: number } | null>(null);
	/** The visit of a link that the view went to. A view goes to each visit one time. */
	const linkedTo = useRef<{ seq: number } | null>(null);
	/** The older pages that the view read to get to the reply of a link (see `LINK_PAGES`). */
	const linkPages = useRef(0);
	/** True while a call of `chat.mark_thread_read` runs. */
	const marking = useRef(false);
	/** The state of the read of the older replies: "loading" while it runs, or the reason of a failure. */
	const [older, setOlder] = useState<{ status: "idle" | "loading" } | { status: "error"; error: string }>({
		status: "idle",
	});
	/**
	 * The distance from the top of the list to its end before older replies came in. The list keeps it, so
	 * the reply that showed stays at its place.
	 */
	const olderAnchor = useRef<number | null>(null);

	const load = useCallback(() => {
		const current = view.current;
		if (!current) return;
		setState({ status: "loading" });
		current.load().catch((error: unknown) => {
			if (view.current === current) setState({ status: "error", error: errorMessage(error) });
		});
	}, []);

	useEffect(() => {
		const follows = createFollowKeeper((next) => {
			if (keeper.current === follows) setFollow(next);
		});
		keeper.current = follows;
		const thread = createThreadView(
			(range) => {
				const ticket = follows.ticket();
				return api.call("chat.list_replies", { room_id: roomId, message_id: parentId, ...range }).then((page) => {
					follows.apply(ticket, page.follow);
					return page;
				});
			},
			(next) => {
				if (view.current === thread) setState({ status: "ready", thread: next });
			},
		);
		view.current = thread;
		// The watch starts before the load, so a change during the load waits in the view and is not lost.
		const stop = watch((event) => {
			if (event.type === "catch-up") thread.catchUp(event.roomVersion);
			else if (event.type === "reset") {
				// The follow of a read from before the restore must not replace the follow of the new load.
				follows.invalidate();
				load();
			} else if (inThread(event.message, parentId)) thread.receive(event.message);
		});
		load();
		return () => {
			view.current = null;
			keeper.current = null;
			stop();
		};
	}, [roomId, parentId, watch, load]);

	/**
	 * Reads the state of the thread again, after an own call whose answer lost its part to an own reply. The
	 * read starts after both, so it has the order of the server.
	 */
	const readFollowAgain = useCallback(() => {
		const follows = keeper.current;
		if (!follows) return;
		const ticket = follows.ticket();
		api
			.call("chat.list_replies", { room_id: roomId, message_id: parentId, limit: 1 })
			.then((page) => follows.apply(ticket, page.follow))
			// The next read of the thread brings the state.
			.catch(() => {});
	}, [roomId, parentId]);

	/**
	 * Reads the replies before the first reply that shows. A scroll to the top of the list and the button
	 * both start it. One read runs at a time.
	 */
	const loadOlder = useCallback(() => {
		const current = view.current;
		const element = body.current;
		if (!current?.current()?.hasOlder || olderAnchor.current !== null) return;
		olderAnchor.current = element ? element.scrollHeight - element.scrollTop : 0;
		setOlder({ status: "loading" });
		current
			.loadOlder()
			.then(() => {
				if (view.current === current) setOlder({ status: "idle" });
			})
			.catch((error: unknown) => {
				olderAnchor.current = null;
				if (view.current === current) setOlder({ status: "error", error: errorMessage(error) });
			});
	}, []);

	// The read marker: the marker of the first state fixes the "New" line. Then, while the view shows on a
	// visible page, each new reply of a different principal moves the marker to the newest reply.
	// The marker never moves past a new reply that did not load. While new replies can be before the replies
	// that show, the view reads the older pages, at most `UNREAD_PAGES`. After that, a scroll reads them.
	const shownThread = state.status === "ready" ? state.thread : null;
	useEffect(() => {
		if (!shownThread || !follow) return;
		if (openMarker.current === undefined) openMarker.current = follow.last_read_seq;
		const first = shownThread.replies[0];
		const newBefore =
			shownThread.hasOlder && first !== undefined && follow.last_read_seq < first.seq && follow.unread_count > 0;
		if (newBefore) {
			if (unreadPages.current < UNREAD_PAGES && olderAnchor.current === null) {
				unreadPages.current += 1;
				loadOlder();
			}
			return;
		}
		if (newFrom === undefined) {
			setNewFrom(firstUnread(shownThread.replies, openMarker.current, ownId));
			return;
		}
		const unread = firstUnread(shownThread.replies, follow.last_read_seq, ownId);
		const follows = keeper.current;
		const newest = shownThread.replies[shownThread.replies.length - 1];
		if (unread === null || !newest || !follows || !visible || marking.current) return;
		marking.current = true;
		const ticket = follows.begin("marker");
		// The marker goes to the newest reply that shows, not to the newest reply of the server: a reply whose
		// socket event is late stays new.
		api
			.call("chat.mark_thread_read", { room_id: roomId, message_id: parentId, seq: newest.seq })
			.then((result) => {
				if (follows.finish(ticket, "marker", result.follow)) readFollowAgain();
			})
			// The marker stays where it was. The next reply, or the next visible moment, tries again.
			.catch(() => follows.finish(ticket, "marker", null))
			.finally(() => {
				marking.current = false;
			});
	}, [shownThread, follow, newFrom, visible, ownId, roomId, parentId, readFollowAgain, loadOlder]);

	// A link to a reply: the view reads older pages until it has the reply, at most `LINK_PAGES`. Then it
	// goes to the reply and marks it. A seq that is not a reply of this thread marks nothing.
	useEffect(() => {
		if (focus === null || linkedTo.current === focus || !shownThread) return;
		const first = shownThread.replies[0];
		if (shownThread.hasOlder && first !== undefined && focus.seq < first.seq) {
			if (linkPages.current < LINK_PAGES && olderAnchor.current === null) {
				linkPages.current += 1;
				loadOlder();
			}
			return;
		}
		linkedTo.current = focus;
		linkPages.current = 0;
		if (!shownThread.replies.some((reply) => reply.seq === focus.seq)) return;
		// The list stays at the reply: a new reply does not move it to its end.
		stick.current = false;
		setMarked({ seq: focus.seq });
	}, [focus, shownThread, loadOlder]);

	useEffect(() => {
		if (marked === null) return;
		body.current?.querySelector(`[data-seq="${marked.seq}"]`)?.scrollIntoView({ block: "center" });
	}, [marked]);

	/**
	 * Puts a link to a message of the view on the clipboard: the link of the room for the first message, and
	 * a link to a reply (the seq of the first message, then the seq of the reply) for a reply.
	 */
	function copyLink(message: ChatMessage) {
		const parentSeq = view.current?.current()?.parent.seq;
		if (parentSeq === undefined) return;
		const path = message.id === parentId ? chatPath(roomId, message.seq) : chatPath(roomId, parentSeq, message.seq);
		navigator.clipboard.writeText(new URL(path, window.location.origin).href).then(
			() => toast({ message: "The link to the message is on the clipboard.", tone: "info" }),
			() => toast({ message: "The browser did not permit a copy to the clipboard.", tone: "error" }),
		);
	}

	async function toggleFollow() {
		const follows = keeper.current;
		if (!follow || !follows || followBusy) return;
		setFollowBusy(true);
		setFollowError(null);
		const ticket = follows.begin("following");
		try {
			const result = await api.call("chat.follow_thread", {
				room_id: roomId,
				message_id: parentId,
				following: !follow.following,
			});
			if (follows.finish(ticket, "following", result.follow)) readFollowAgain();
		} catch (error) {
			follows.finish(ticket, "following", null);
			setFollowError(errorMessage(error));
		} finally {
			setFollowBusy(false);
		}
	}

	// The focus goes to the one action of an error, so a keyboard can try again at once.
	useEffect(() => {
		if (state.status === "error") retry.current?.focus();
	}, [state.status]);

	// A new reply moves the list to its end when the list showed its end.
	const replyCount = state.status === "ready" ? state.thread.replies.length : 0;
	useLayoutEffect(() => {
		const element = body.current;
		if (element && replyCount > 0 && stick.current) element.scrollTop = element.scrollHeight;
	}, [replyCount]);

	// After older replies came in above the list, the list keeps the reply that showed at its place.
	const firstReply = state.status === "ready" ? state.thread.replies[0]?.id : undefined;
	// biome-ignore lint/correctness/useExhaustiveDependencies: the effect reads and moves the DOM only.
	useLayoutEffect(() => {
		const element = body.current;
		const anchor = olderAnchor.current;
		if (anchor === null) return;
		olderAnchor.current = null;
		if (element) element.scrollTop = element.scrollHeight - anchor;
	}, [firstReply]);

	/** Gives the focus to the box of the reply. */
	const focusBox = useCallback(() => composer.current?.focus(), []);

	/** Keeps the list at its end when a picture or a video gets its size, if the list showed its end. */
	const keepEnd = useCallback(() => {
		const element = body.current;
		if (element && stick.current) element.scrollTop = element.scrollHeight;
	}, []);

	/** Closes the view, unless the box has a reply or files: one key must not delete a reply. */
	const closeUnlessTyped = () => {
		if (draft === null && files.list.length === 0) onClose();
	};

	/** The characters of the reply above the limit of a message, or 0. */
	const replyOver = draft ? Math.max(0, bodyText(draft).length - CHAT_LIMITS.messageChars) : 0;
	/** True when the reply has text or files, and each file is in the drive. */
	const canSend = canSendWith(draft !== null, files.list) && replyOver === 0;

	/** Removes the preview of a link of an own reply. The link stays in the text. */
	function removePreview(id: string, url: string) {
		api.call("chat.remove_link_preview", { room_id: roomId, message_id: id, url }).then(
			({ message }) => view.current?.receive(message),
			(error: unknown) => toast({ message: errorMessage(error), tone: "error" }),
		);
	}

	async function send() {
		const thread = view.current?.current();
		if (!canSend || sending || !thread || thread.parent.deleted) return;
		const sent = draft;
		// Each file is in the drive. The files stay in the box until the room has the reply, and from now on
		// nothing puts them in the trash.
		const sentFiles = attachments.take() ?? [];
		const fileIds = sentFiles.map((file) => file.item_id);
		const attempt = replyAttempt(lastAttempt.current, JSON.stringify({ body: sent, alsoInRoom, fileIds }), () =>
			crypto.randomUUID(),
		);
		lastAttempt.current = attempt;
		setSending(true);
		setSendError(null);
		try {
			const { message } = await api.call("chat.post_message", {
				room_id: roomId,
				parent_id: parentId,
				...(sent ? { body: sent } : {}),
				...(fileIds.length > 0 ? { file_ids: fileIds } : {}),
				idempotency_key: attempt.key,
				...(alsoInRoom ? { also_in_room: true } : {}),
			});
			view.current?.receive(message);
			if (message.also_in_room) onSentToRoom(message);
			// The room makes the author of a reply follow the thread, with its marker at its reply.
			keeper.current?.local((current) => ({
				following: true,
				last_read_seq: Math.max(current.last_read_seq, message.seq),
				unread_count: 0,
			}));
			lastAttempt.current = null;
			stick.current = true;
			setAlsoInRoom(false);
			attachments.release(sentFiles);
			// Text that the person typed during the send stays in the box.
			if (draftNow.current === sent) {
				composer.current?.clear();
				draftNow.current = null;
				setDraft(null);
			}
			// The store loses the draft only while it has the sent reply. The view can close during the send, and
			// a view of the thread that opened after it can have a newer draft.
			const stored = drafts.get(draftKey);
			if (sent && stored && sameInBox(stored, sent)) drafts.set(draftKey, null);
		} catch (error) {
			// The box keeps the reply. A second send of the same reply keeps the key, so it posts one time.
			// A refusal is an answer: that attempt stored nothing. A file that no send with a lost answer took is
			// surely in no reply, so it is part of no send, and a close puts it in the trash. A file of a send
			// with a lost answer stays protected, also after a refusal of a later send with a different key.
			const refused = error instanceof ApiError && error.status < 500;
			if (refused) attachments.unmark(sentFiles.filter((file) => !uncertainFiles.current.has(file.item_id)));
			else for (const file of sentFiles) uncertainFiles.current.add(file.item_id);
			setSendError(errorMessage(error));
		} finally {
			setSending(false);
		}
	}

	async function saveEdit() {
		if (!editing || !editSavable(editing)) return;
		const opened = editing;
		const { id, files } = opened;
		const body = editedBody(opened);
		// As in the room, the call sends only the parts that the person changed: the message can change on a
		// different device while the box is open, and a part that the person did not touch must not go back.
		const textChanged = body !== null && !sameInBox(opened.base, body);
		const filesChanged = !sameFileIds(files, opened.initialFiles);
		setEditing(null);
		if (!textChanged && !filesChanged) return;
		setActionError(null);
		editLine(id, async () => {
			try {
				const { message } = await api.call("chat.edit_message", {
					room_id: roomId,
					message_id: id,
					...(textChanged && body ? { body } : {}),
					...(filesChanged ? { file_ids: files.map((file) => file.item_id) } : {}),
				});
				view.current?.receive(message);
			} catch (error) {
				// The edit box opens again with the new body and files, so the person does not do the edit again.
				setEditing((current) => current ?? { ...opened, initial: body ?? opened.initial });
				setActionError(errorMessage(error));
			}
		});
	}

	/**
	 * Adds or removes a reaction of the person, as in the room (`createToggleLine`): a second click of the
	 * same kind while its call runs does nothing, and a click of the other kind waits for that call.
	 */
	function react(id: string, emoji: string, add: boolean) {
		setActionError(null);
		const signedIn = accountChangeCount();
		reactions(`${id} ${emoji}`, add, async () => {
			// A click that waited does not go out after a sign-out: the next sign-in is a different session.
			if (accountChangeCount() !== signedIn) return;
			try {
				const { message } = await api.call(add ? "chat.add_reaction" : "chat.remove_reaction", {
					room_id: roomId,
					message_id: id,
					emoji,
				});
				view.current?.receive(message);
				// As in the room: a reaction counts for the quick reactions, unless the person signed out.
				if (add && accountChangeCount() === signedIn) countEmoji(draftStorage(), ownId, emoji);
			} catch (error) {
				setActionError(errorMessage(error));
			}
		});
	}

	/** Deletes a message. The answer has no message, so the view reads the changes of the thread. */
	async function remove(id: string) {
		await api.call("chat.delete_message", { room_id: roomId, message_id: id });
		view.current?.catchUp();
	}

	function triggerCardAction(messageId: string, cardId: string, actionId: string) {
		setActionError(null);
		api
			.call("chat.trigger_card_action", {
				room_id: roomId,
				message_id: messageId,
				card_id: cardId,
				action_id: actionId,
				idempotency_key: crypto.randomUUID(),
			})
			.then(
				() => {
					toast({ message: "Action recorded.", tone: "info" });
				},
				(error) => {
					setActionError(errorMessage(error));
				},
			);
	}

	/** The props of `MessageItem` for one message of the view. */
	function itemProps(message: ChatMessage) {
		const own = message.author.principal_id === ownId;
		return {
			message,
			rowKey: message.id,
			marked: message.seq === marked?.seq,
			onCopyLink: () => copyLink(message),
			pending: null,
			mentions,
			head: true,
			fullDates: true,
			own,
			canDelete: own || canDeleteAll,
			editing: editing?.id === message.id ? editing : null,
			onEditStart: () => {
				setActionError(null);
				const initial = message.body ?? textToBody(message.text);
				setEditing(startEditing(message, initial));
			},
			onEditChange: (next: ChatBody | null) =>
				setEditing((current) => (current?.id === message.id ? { ...current, body: next } : current)),
			onEditRemoveFile: (itemId: string) =>
				setEditing((current) =>
					current?.id === message.id
						? { ...current, files: current.files.filter((file) => file.item_id !== itemId) }
						: current,
				),
			onRemovePreview: (url: string) => removePreview(message.id, url),
			onFocusBox: focusBox,
			onMediaLoad: keepEnd,
			onEditSave: () => void saveEdit(),
			onEditCancel: () => setEditing(null),
			onDelete: () => setDialog({ type: "delete", message }),
			onOpenThread: null,
			onShowEdits: readsEdits ? () => setDialog({ type: "edits", message }) : null,
			onSendAgain: () => {},
			onSendCancel: () => {},
			ownId,
			quickEmoji,
			onReact: (emoji: string, add: boolean) => react(message.id, emoji, add),
			onCardAction: (cardId: string, actionId: string) => triggerCardAction(message.id, cardId, actionId),
		};
	}

	const thread = state.status === "ready" ? state.thread : null;
	return (
		<aside
			className={dropping ? "chat-thread chat-thread-drop" : "chat-thread"}
			data-file-drop="thread"
			aria-labelledby={headingId}
			onKeyDown={(event) => {
				// Escape in a dialog of the view (a delete, the earlier versions, the list of emoji) closes that dialog only.
				const inDialog = event.target instanceof Element && event.target.closest('dialog, [role="dialog"]') !== null;
				if (event.key === "Escape" && !event.defaultPrevented && !inDialog) {
					event.preventDefault();
					closeUnlessTyped();
				}
			}}
		>
			<header className="chat-thread-header">
				<h2 id={headingId}>Thread</h2>
				<span className="chat-thread-room">{roomTitle}</span>
				{follow && (
					<button
						type="button"
						className={follow.following ? "button button-small chat-thread-following" : "button button-small"}
						aria-pressed={follow.following}
						title={
							follow.following
								? "You get the new replies of this thread. Click to stop."
								: "Get the new replies of this thread"
						}
						disabled={followBusy}
						onClick={() => void toggleFollow()}
					>
						{follow.following ? "Following" : "Follow"}
					</button>
				)}
				<button type="button" className="icon-button" aria-label="Close the thread" title="Close" onClick={onClose}>
					<Icon name="close" size={18} />
				</button>
			</header>
			{followError && (
				<p className="chat-thread-follow-error" role="alert">
					The follow did not change. {followError}
				</p>
			)}
			{state.status === "loading" && (
				<p className="list-state" role="status">
					Loading the thread…
				</p>
			)}
			{state.status === "error" && (
				<div className="list-state" role="alert">
					<p>{state.error}</p>
					<button type="button" className="button" onClick={load} ref={retry}>
						Try again
					</button>
				</div>
			)}
			{thread && (
				<>
					<div
						className="chat-thread-body"
						ref={body}
						onScroll={(event) => {
							const element = event.currentTarget;
							stick.current = element.scrollHeight - element.scrollTop - element.clientHeight < STICK_PX;
							// Near the top, the older replies come in. A failed read waits for the button.
							if (element.scrollTop < OLDER_PX && older.status === "idle") loadOlder();
						}}
					>
						<ul className="chat-thread-parent">
							<MessageItem {...itemProps(thread.parent)} />
						</ul>
						{actionError && (
							<p className="chat-thread-action-error" role="alert">
								The change did not go through. {actionError}
							</p>
						)}
						<p className="chat-thread-count">
							{thread.hasOlder
								? // Only the newest part of the replies shows: the count is the count of the thread.
									plural(thread.parent.thread?.reply_count ?? thread.replies.length, "reply", "replies")
								: thread.replies.length === 0
									? "No replies yet"
									: plural(thread.replies.length, "reply", "replies")}
						</p>
						{thread.hasOlder && (
							<p className="chat-more">
								<button
									type="button"
									className="button button-small"
									disabled={older.status === "loading"}
									onClick={loadOlder}
								>
									{older.status === "loading" ? "Loading…" : "Show older replies"}
								</button>
							</p>
						)}
						{older.status === "error" && (
							<p className="chat-thread-action-error" role="alert">
								The older replies did not load. {older.error}
							</p>
						)}
						<div role="log" aria-label="Replies">
							<ol className="chat-thread-replies">
								{thread.replies.map((reply) => (
									<Fragment key={reply.id}>
										{reply.seq === newFrom && (
											<li className="chat-new">
												<span>New</span>
											</li>
										)}
										<MessageItem {...itemProps(reply)} className="chat-thread-reply" />
									</Fragment>
								))}
							</ol>
						</div>
					</div>
					{thread.parent.deleted ? (
						<p className="chat-thread-closed">The message was deleted, so the thread takes no new reply.</p>
					) : (
						<form
							className="chat-thread-composer"
							onSubmit={(event) => {
								event.preventDefault();
								void send();
							}}
						>
							<div className="chat-composer-box">
								<ChatComposer
									ref={composer}
									id={boxId}
									label="Reply in the thread"
									placeholder="Reply…"
									initial={draft}
									onChange={changeDraft}
									onSubmit={() => void send()}
									onCancel={closeUnlessTyped}
									onFiles={addFiles}
									mentions={mentions}
									placement="above"
									autofocus
									files={
										<AttachmentChips
											files={files.list}
											notice={files.notice}
											busy={sending}
											onRetry={attachments.retry}
											onRemove={attachments.remove}
											onFocusAway={focusBox}
										/>
									}
								>
									<span className="chat-composer-actions">
										{drive && <AttachButton count={files.list.length} onFiles={addFiles} />}
										<button
											type="submit"
											className="chat-send"
											aria-label="Send the reply"
											title="Send (Enter)"
											disabled={!canSend || sending}
										>
											<Icon name="arrowUp" size={18} />
										</button>
									</span>
								</ChatComposer>
							</div>
							{filesNote(files.list) !== null && (
								<p className="chat-composer-files-note" role="status">
									{filesNote(files.list)}
								</p>
							)}
							{replyOver > 0 && (
								<p className="chat-composer-limit" role="status">
									The reply has {plural(replyOver, "character")} more than the limit of{" "}
									{CHAT_LIMITS.messageChars.toLocaleString()}.
								</p>
							)}
							<label className="chat-thread-also">
								<input type="checkbox" checked={alsoInRoom} onChange={(event) => setAlsoInRoom(event.target.checked)} />
								Also send to {roomTitle}
							</label>
							{sendError && (
								<p className="chat-send-failed" role="alert">
									Not sent. {sendError} Press Enter to send it again.
								</p>
							)}
						</form>
					)}
				</>
			)}
			{dialog?.type === "delete" && (
				<ConfirmDialog
					title="Delete this message?"
					confirmLabel="Delete"
					danger
					onClose={() => setDialog(null)}
					onConfirm={() => remove(dialog.message.id)}
				>
					<p>The text of the message is deleted for each member. This cannot be undone.</p>
				</ConfirmDialog>
			)}
			{dialog?.type === "edits" &&
				(() => {
					// The newest copy of the message. A delete removes the earlier versions, so the dialog closes.
					const current =
						thread &&
						(thread.parent.id === dialog.message.id
							? thread.parent
							: thread.replies.find((reply) => reply.id === dialog.message.id));
					const shown = current ?? dialog.message;
					if (shown.deleted) return null;
					return (
						<EditHistoryDialog
							key={shown.edited_at ?? ""}
							roomId={roomId}
							message={shown}
							mentions={mentions}
							onClose={() => setDialog(null)}
						/>
					);
				})()}
		</aside>
	);
}

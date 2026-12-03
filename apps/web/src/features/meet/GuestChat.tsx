import { type GuestChatMessage, MEET_LIMITS } from "@asterra/contracts";
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { errorMessage } from "../../lib/api.ts";
import { Icon } from "../../lib/icons.tsx";
import { callApi } from "./callApi.ts";

// The in-call messages of a guest: plain text only. A guest is not a member of the organization, so it has no chat
// room, no editor and no chat chunk. Each read and each send goes to the guest routes of the call with the
// participant token, and the server shows only the messages from the admission of the guest on. A `chat` frame on
// the socket of the call, a new socket and a timer start a read of the changes.

export interface GuestChatProps {
	code: string;
	token: string;
	/** False when the host lets only the host send messages. */
	canSend: boolean;
	/** True while the panel shows. The panel stays mounted while it is closed, to count the new messages. */
	open: boolean;
	/** The call view puts the read of the changes here, for the `chat` frames of the socket of the call. */
	signal: RefObject<() => void>;
	onUnread(count: number): void;
	onClose(): void;
}

/** The time between two reads of the changes, for a `chat` frame that did not arrive. */
const SYNC_MS = 30_000;

function bySeq(a: GuestChatMessage, b: GuestChatMessage): number {
	return a.seq - b.seq;
}

function timeLabel(iso: string): string {
	return new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

export function GuestChat({ code, token, canSend, open, signal, onUnread, onClose }: GuestChatProps) {
	const [messages, setMessages] = useState<readonly GuestChatMessage[]>([]);
	const [loaded, setLoaded] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [text, setText] = useState("");
	const [sending, setSending] = useState(false);
	const [sendError, setSendError] = useState<string | null>(null);
	const [seenSeq, setSeenSeq] = useState(0);
	const version = useRef(0);
	const reading = useRef<Promise<void> | null>(null);
	const again = useRef(false);
	/** The key of a send that failed. A second try of the same text uses the same key, so the room stores one message. */
	const retry = useRef<{ text: string; key: string } | null>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const stick = useRef(true);
	const box = useRef<HTMLTextAreaElement>(null);

	const merge = useCallback((incoming: readonly GuestChatMessage[]) => {
		if (incoming.length === 0) return;
		setMessages((current) => {
			const byId = new Map(current.map((message) => [message.id, message]));
			for (const message of incoming) {
				const known = byId.get(message.id);
				if (!known || known.version <= message.version) byId.set(message.id, message);
			}
			return [...byId.values()].sort(bySeq);
		});
	}, []);

	// One read at a time. A signal during a read starts one more read after it.
	const sync = useCallback(() => {
		if (reading.current) {
			again.current = true;
			return;
		}
		reading.current = (async () => {
			try {
				do {
					again.current = false;
					for (;;) {
						const page = await callApi.guestMessages(code, token, version.current);
						merge(page.messages);
						version.current = Math.max(version.current, page.version);
						if (!page.has_more) break;
					}
				} while (again.current);
				setError(null);
			} catch (caught) {
				setError(errorMessage(caught));
			} finally {
				setLoaded(true);
				reading.current = null;
			}
		})();
	}, [code, token, merge]);

	useEffect(() => {
		signal.current = sync;
		sync();
		const timer = window.setInterval(() => {
			if (document.visibilityState === "visible") sync();
		}, SYNC_MS);
		return () => {
			window.clearInterval(timer);
			signal.current = () => {};
		};
	}, [signal, sync]);

	// The new messages: the messages of other people that the person did not see while the panel showed.
	const lastSeq = messages[messages.length - 1]?.seq ?? 0;
	useEffect(() => {
		if (open && lastSeq > seenSeq) setSeenSeq(lastSeq);
	}, [open, lastSeq, seenSeq]);
	const unread = messages.filter((message) => message.seq > seenSeq && !message.own && !message.deleted).length;
	useEffect(() => onUnread(unread), [unread, onUnread]);
	useEffect(() => () => onUnread(0), [onUnread]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: new messages and a new open move the list.
	useLayoutEffect(() => {
		const list = scrollRef.current;
		if (list && stick.current) list.scrollTop = list.scrollHeight;
	}, [messages, open]);
	useEffect(() => {
		if (open) box.current?.focus();
	}, [open]);

	async function send() {
		const value = text.trim();
		if (value === "" || sending || !canSend) return;
		const key = retry.current?.text === value ? retry.current.key : crypto.randomUUID();
		retry.current = { text: value, key };
		setSending(true);
		setSendError(null);
		try {
			const { message } = await callApi.guestSend(code, token, value, key);
			retry.current = null;
			stick.current = true;
			merge([message]);
			// The person can write during the send. Only the text that was sent goes away.
			setText((current) => (current.trim() === value ? "" : current));
		} catch (caught) {
			setSendError(errorMessage(caught));
		} finally {
			setSending(false);
		}
	}

	return (
		<aside className="meet-chat-panel" aria-label="In-call messages" hidden={!open}>
			<header className="meet-chat-header">
				<h2 className="meet-panel-title">In-call messages</h2>
				<button
					type="button"
					className="icon-button icon-button-small"
					aria-label="Close in-call messages"
					title="Close"
					onClick={onClose}
				>
					<Icon name="close" size={16} />
				</button>
			</header>
			<div
				className="meet-chat-scroll meet-guest-scroll"
				ref={scrollRef}
				tabIndex={-1}
				onScroll={(event) => {
					const list = event.currentTarget;
					stick.current = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
				}}
			>
				{error && (
					<div className="meet-chat-note" role="alert">
						<p>{error}</p>
						<button type="button" className="button button-small" onClick={sync}>
							Try again
						</button>
					</div>
				)}
				{!loaded ? (
					<p className="meet-chat-note" role="status">
						Loading the messages…
					</p>
				) : messages.length === 0 ? (
					<p className="meet-chat-note">You see the messages from the time that the host let you in.</p>
				) : (
					<ol className="meet-guest-messages" role="log" aria-label="In-call messages">
						{messages.map((message) => (
							<GuestMessage key={message.id} message={message} />
						))}
					</ol>
				)}
			</div>
			{canSend ? (
				<form
					className="meet-chat-composer meet-guest-composer"
					onSubmit={(event) => {
						event.preventDefault();
						void send();
					}}
				>
					<textarea
						ref={box}
						className="input meet-guest-box"
						aria-label="Send a message to everyone"
						placeholder="Send a message"
						rows={2}
						maxLength={MEET_LIMITS.guestMessageChars}
						value={text}
						onChange={(event) => setText(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
								event.preventDefault();
								void send();
							}
						}}
					/>
					<button
						type="submit"
						className="meet-guest-send"
						aria-label="Send the message"
						title="Send (Enter)"
						disabled={sending || text.trim() === ""}
					>
						<Icon name="arrowUp" size={18} />
					</button>
					{sendError && (
						<p className="meet-guest-error" role="alert">
							{sendError}
						</p>
					)}
				</form>
			) : (
				<p className="meet-chat-note" role="status">
					The host turned off messages from participants. You can read the messages.
				</p>
			)}
		</aside>
	);
}

function GuestMessage({ message }: { message: GuestChatMessage }) {
	return (
		<li className="meet-guest-message">
			<p className="meet-guest-meta">
				<strong>{message.own ? "You" : message.author.display_name}</strong>
				{message.author.kind === "guest" && !message.own && <span className="meet-badge">Guest</span>}
				{message.author.kind === "agent" && <span className="meet-badge">Agent</span>}
				<time className="meet-muted" dateTime={message.created_at}>
					{timeLabel(message.created_at)}
				</time>
			</p>
			{message.deleted ? (
				<p className="meet-guest-text meet-muted">This message was deleted.</p>
			) : (
				<>
					{message.text !== "" && <p className="meet-guest-text">{message.text}</p>}
					{message.files > 0 && (
						<p className="meet-guest-text meet-muted">
							{message.files === 1 ? "1 file" : `${message.files} files`}. Only members of the organization see files.
						</p>
					)}
					{message.edited_at !== null && <p className="meet-guest-text meet-muted">(edited)</p>}
				</>
			)}
		</li>
	);
}

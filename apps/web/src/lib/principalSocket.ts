import { type ChatActivity, EVENTS_SOCKET_PATH, EVENTS_SOCKET_PROTOCOL, PrincipalEvent } from "@asterra/contracts";
import { createLiveSocket, type LiveSocket } from "../features/chat/socket.ts";

const listeners = new Set<(event: PrincipalEvent) => void>();
const connections = new Set<(live: boolean) => void>();
const replacedListeners = new Set<(replaced: boolean) => void>();
let connection: LiveSocket | null = null;
let live = false;
let replaced = false;

function setReplaced(next: boolean): void {
	if (replaced === next) return;
	replaced = next;
	for (const listener of replacedListeners) listener(next);
}

export function onPrincipalEvent(listener: (event: PrincipalEvent) => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function onPrincipalConnection(listener: (live: boolean) => void): () => void {
	connections.add(listener);
	return () => {
		connections.delete(listener);
	};
}

/**
 * Calls `listener` with true when the server closed the socket of this tab because the person opened too many
 * (`EVENTS_SOCKET_CLOSE.replaced`), and with false when it opens again.
 */
export function onPrincipalReplaced(listener: (replaced: boolean) => void): () => void {
	replacedListeners.add(listener);
	return () => {
		replacedListeners.delete(listener);
	};
}

export function principalSocketReplaced(): boolean {
	return replaced;
}

/** Opens the socket again after `replaced`. The oldest socket of the person then closes. */
export function retryPrincipalSocket(): void {
	if (!replaced) return;
	setReplaced(false);
	connection?.restart();
}

export function principalSocketLive(): boolean {
	return live;
}

export function sendPrincipalFrame(frame: ChatActivity): void {
	connection?.send(JSON.stringify(frame));
}

/** Each signed-in tab has one socket. It stays open when the person leaves Chat. */
export function startPrincipalSocket(): () => void {
	const socket = createLiveSocket<PrincipalEvent>({
		connect(handlers) {
			const url = new URL(EVENTS_SOCKET_PATH, window.location.href);
			url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
			const opened = new WebSocket(url);
			opened.onmessage = (event) => handlers.message(event.data);
			opened.onclose = (event) => handlers.close(event.code);
			return { send: (data) => opened.send(data), close: () => opened.close(1000) };
		},
		parse(value) {
			const event = PrincipalEvent.safeParse(value);
			return event.success ? event.data : null;
		},
		protocol: EVENTS_SOCKET_PROTOCOL,
		onReplaced() {
			setReplaced(true);
		},
		onLive(next) {
			live = next;
			for (const listener of connections) listener(next);
		},
		onEvent(event) {
			for (const listener of listeners) listener(event);
		},
	});
	connection = socket;
	const wake = () => {
		if (document.visibilityState === "visible") socket.wake();
	};
	document.addEventListener("visibilitychange", wake);
	window.addEventListener("focus", wake);
	window.addEventListener("online", wake);
	return () => {
		socket.close();
		connection = null;
		setReplaced(false);
		document.removeEventListener("visibilitychange", wake);
		window.removeEventListener("focus", wake);
		window.removeEventListener("online", wake);
	};
}

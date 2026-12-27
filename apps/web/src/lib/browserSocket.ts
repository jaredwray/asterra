import type { Connection, SocketHandlers } from "../features/chat/socket.ts";

/** One WebSocket connection to a path of this origin, for `createLiveSocket`. The session cookie authenticates it. */
export function openSocket(path: string, handlers: SocketHandlers): Connection {
	const url = new URL(path, window.location.href);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	const socket = new WebSocket(url);
	socket.onmessage = (event) => handlers.message(event.data);
	// A connection that fails also closes, so the close is the only end.
	socket.onclose = (event) => handlers.close(event.code);
	return {
		send: (data) => socket.send(data),
		close: () => socket.close(1000),
	};
}

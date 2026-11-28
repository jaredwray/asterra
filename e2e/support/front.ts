import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";

// The front server of the tests. The tests and the browsers send each request to it, and it sends the request on
// to `wrangler dev`. It is there because `wrangler dev` loses requests in two ways, which the release does not do:
//
// 1. workerd closes a connection that had no request for 5 seconds, and tells the client no time. A client that
//    keeps connections (the request context of Playwright) can send a request at the moment of the close. The
//    request then fails with ECONNRESET.
// 2. `wrangler dev` is two workerd processes: a proxy and the Worker. The proxy keeps connections to the Worker
//    with the same 5 seconds on each side. A request at the moment of the close never gets to the Worker. The
//    proxy sends a GET again by itself, and answers a different method with 500 "Network connection lost.".
//
// The front server keeps the connections of its clients for a longer time and tells them that time, and it uses
// a new connection for each request to `wrangler dev`. So case 1 cannot occur. For case 2, it sends the request
// again one time. It does that only for the answer of the proxy that says the Worker did not get the request. An
// error of the Worker itself is a problem document (`application/problem+json`), and goes to the client as it is.

/** The headers of one connection. They do not go to the other side. */
const CONNECTION_HEADERS: ReadonlySet<string> = new Set(["connection", "keep-alive", "transfer-encoding"]);

/** The clients keep a connection without a request for this time. No test waits that long between two requests. */
const KEEP_ALIVE_MS = 120_000;

/** The start of the 500 of the proxy of `wrangler dev` when it lost its connection to the Worker. It is plain text. */
const LOST_CONNECTION = "Error: Network connection lost.";

export interface Front {
	/** The number of requests that the front server sent again. */
	resent(): number;
	stop(): Promise<void>;
}

/** The headers in the format of `rawHeaders`, without the headers of the connection. */
function passHeaders(raw: readonly string[]): string[] {
	const headers: string[] = [];
	for (let index = 0; index + 1 < raw.length; index += 2) {
		const name = raw[index] as string;
		if (!CONNECTION_HEADERS.has(name.toLowerCase())) headers.push(name, raw[index + 1] as string);
	}
	return headers;
}

/** True for the 500 of the proxy of `wrangler dev` after it lost its connection to the Worker. */
function isLostConnection(status: number, contentType: string | undefined, body: string): boolean {
	return status === 500 && (contentType ?? "").startsWith("text/plain") && body.startsWith(LOST_CONNECTION);
}

/**
 * Starts the front server on `port`. It sends each request to `wrangler dev` on `workerPort`, with the Host header
 * of the client, so the Worker sees the origin of the tests. `note` gets a line for each request that it sent again.
 */
export async function startFront(port: number, workerPort: number, note: (line: string) => void): Promise<Front> {
	let resent = 0;
	const tunnels = new Set<Duplex>();

	function send(request: http.IncomingMessage, response: http.ServerResponse, body: Buffer, again: boolean): void {
		const headers = passHeaders(request.rawHeaders);
		// The body is complete, so a request that came in chunks gets its length.
		if (request.headers["content-length"] === undefined && body.byteLength > 0) {
			headers.push("content-length", String(body.byteLength));
		}
		headers.push("connection", "close");
		const forward = http.request({
			host: "localhost",
			port: workerPort,
			method: request.method,
			path: request.url,
			headers,
			// A new connection for each request: no request goes on a connection that workerd closes.
			agent: false,
			setHost: false,
		});
		// A client that goes away ends the request to the Worker too, for example at the end of a stream.
		const cancel = () => forward.destroy();
		response.once("close", cancel);
		forward.on("error", (error) => {
			response.off("close", cancel);
			if (response.headersSent) {
				response.destroy();
				return;
			}
			response.writeHead(502, { "content-type": "text/plain" });
			response.end(`The front server of the tests got no answer from wrangler dev: ${error.message}`);
		});
		forward.on("response", (answer) => {
			const status = answer.statusCode ?? 502;
			const answerHeaders = passHeaders(answer.rawHeaders);
			const encoded = answer.headers["content-encoding"] !== undefined;
			if (status !== 500 || encoded) {
				response.writeHead(status, answer.statusMessage, answerHeaders);
				answer.pipe(response);
				return;
			}
			// A 500 is small. The front server reads it to find the answer of the proxy for a lost connection.
			const chunks: Buffer[] = [];
			answer.on("data", (chunk: Buffer) => chunks.push(chunk));
			answer.on("end", () => {
				const text = Buffer.concat(chunks);
				if (!again && isLostConnection(status, answer.headers["content-type"], text.toString("utf8"))) {
					resent += 1;
					note(
						`[e2e:front] ${request.method} ${request.url}: wrangler dev lost its connection to the Worker before the Worker got the request. The front server sent the request again.\n`,
					);
					response.off("close", cancel);
					send(request, response, body, true);
					return;
				}
				response.writeHead(status, answer.statusMessage, answerHeaders);
				response.end(text);
			});
		});
		forward.end(body);
	}

	const server = http.createServer((request, response) => {
		// The answer has the Date header of the Worker, or none.
		response.sendDate = false;
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("error", () => response.destroy());
		request.on("end", () => send(request, response, Buffer.concat(chunks), false));
	});
	server.keepAliveTimeout = KEEP_ALIVE_MS;

	// A WebSocket: the bytes go between the client and `wrangler dev` with no change.
	server.on("upgrade", (request: http.IncomingMessage, client: Duplex, head: Buffer) => {
		const worker = net.connect({ host: "localhost", port: workerPort });
		const end = () => {
			tunnels.delete(client);
			worker.destroy();
			client.destroy();
		};
		tunnels.add(client);
		worker.on("error", end);
		client.on("error", end);
		worker.on("close", end);
		client.on("close", end);
		worker.on("connect", () => {
			const lines = [`${request.method} ${request.url} HTTP/1.1`];
			for (let index = 0; index + 1 < request.rawHeaders.length; index += 2) {
				lines.push(`${request.rawHeaders[index]}: ${request.rawHeaders[index + 1]}`);
			}
			worker.write(`${lines.join("\r\n")}\r\n\r\n`);
			if (head.byteLength > 0) worker.write(head);
			worker.pipe(client);
			client.pipe(worker);
		});
	});

	await new Promise<void>((done, failed) => {
		server.once("error", failed);
		server.listen(port, () => done());
	});

	return {
		resent: () => resent,
		stop: async () => {
			for (const tunnel of tunnels) tunnel.destroy();
			const closed = new Promise((done) => server.close(done));
			server.closeAllConnections();
			await closed;
		},
	};
}

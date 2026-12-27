// Usage: ASTERRA_API_KEYS=<key>,<key>,<key> node tools/load/docs-live.ts [--url http://localhost:8787]
// Many clients type in one doc at the same time. The result is the time from a change of one client until each other
// client has it.
import { parseArgs } from "node:util";
import { createClient, DOC_SOCKET_LIMITS, type DocSocketEvent, docSocketPath } from "@asterra/contracts";
import { applySteps, contentToDoc, docToContent, rebaseBatch, stepOf } from "@asterra/contracts/doc-model";

type Doc = ReturnType<typeof contentToDoc>;
type Step = ReturnType<typeof stepOf>;

const USAGE = `Usage: ASTERRA_API_KEYS=<key>,<key>,<key> pnpm load:docs [options]

Many clients type in one new doc. One principal can have ${DOC_SOCKET_LIMITS.socketsPerPrincipal} clients.

  --url <url>       The instance. Default: http://localhost:8787
  --clients <n>     The number of clients. Default: 25
  --seconds <n>     The time for which the clients type. Default: 30
  --target <ms>     The largest p95. Default: 1000
`;

/** One client: it sends one batch at a time, and moves its changes over the changes of the others. */
class Client {
	private readonly socket: WebSocket;
	private readonly block: number;
	private readonly heard: (client: string, at: number) => void;
	private confirmed!: Doc;
	private version = 0;
	private pending: Step[] = [];
	private sent = 0;
	private waiting = false;
	id = "";
	failure: string | null = null;
	readonly ready: Promise<void>;

	constructor(url: URL, key: string, block: number, heard: (client: string, at: number) => void) {
		this.block = block;
		this.heard = heard;
		// Node sends the headers of this option. The option is not in the standard of browsers.
		const options = { headers: { authorization: `Bearer ${key}` } };
		this.socket = new WebSocket(url, options as unknown as string[]);
		this.ready = new Promise((resolve, reject) => {
			this.socket.onmessage = ({ data }) => {
				if (data === "pong") return;
				try {
					this.take(JSON.parse(String(data)) as DocSocketEvent);
				} catch (error) {
					this.failure = String(error);
				}
				if (this.id) resolve();
			};
			this.socket.onclose = ({ code }) => {
				this.failure ??= `the socket closed with ${code}`;
				reject(new Error(this.failure));
			};
		});
	}

	get idle(): boolean {
		return !this.waiting && this.pending.length === 0;
	}

	get content(): string {
		return JSON.stringify(docToContent(this.confirmed));
	}

	/** Types text in the paragraph of this client, and sends it when no batch is on its way. */
	type(text: string): boolean {
		if (this.waiting) return false;
		let end = -1;
		for (let index = 0; index <= this.block; index++) end += this.confirmed.child(index).nodeSize;
		const slice = { content: [{ type: "text", text }] };
		this.pending = [stepOf(this.confirmed, { stepType: "replace", from: end, to: end, slice })];
		this.sent = 1;
		this.waiting = true;
		this.socket.send(
			JSON.stringify({
				type: "steps",
				client_id: this.id,
				base_revision: this.version,
				steps: this.pending.map((step) => step.toJSON()),
			}),
		);
		return true;
	}

	close(): void {
		this.socket.onclose = null;
		this.socket.close(1000);
	}

	private take(event: DocSocketEvent): void {
		if (event.type === "hello") {
			if (!event.content) throw new Error("the first hello has no content");
			this.confirmed = contentToDoc(event.content);
			this.version = event.revision;
			this.id = event.client_id;
		} else if (event.type === "steps") {
			if (event.base_revision !== this.version) throw new Error("a batch is missing");
			const steps = event.steps.map((step) => stepOf(this.confirmed, step));
			this.pending = rebaseBatch(this.confirmed, this.pending, [steps]);
			this.sent = this.pending.length;
			this.confirmed = applySteps(this.confirmed, event.steps);
			this.version += steps.length;
			if (event.client_id) this.heard(event.client_id, performance.now());
		} else if (event.type === "ack") {
			if (event.steps !== this.sent) throw new Error("the count of an answer is not correct");
			this.confirmed = applySteps(
				this.confirmed,
				this.pending.map((step) => step.toJSON()),
			);
			this.version += event.steps;
			this.pending = [];
			this.waiting = false;
		} else if (event.type === "refused") {
			throw new Error(`the server refused a batch: ${event.code}`);
		}
	}
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function count(value: string | undefined, fallback: number): number {
	const number = Number(value ?? fallback);
	if (!Number.isInteger(number) || number < 1) throw new Error(`"${value}" is not a number above 0.`);
	return number;
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			url: { type: "string" },
			clients: { type: "string" },
			seconds: { type: "string" },
			target: { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) {
		console.log(USAGE);
		return;
	}
	const origin = new URL(values.url ?? "http://localhost:8787").origin;
	const total = count(values.clients, 25);
	const seconds = count(values.seconds, 30);
	const target = count(values.target, 1000);
	const keys = (process.env.ASTERRA_API_KEYS ?? "").split(",").filter(Boolean);
	const needed = Math.ceil(total / DOC_SOCKET_LIMITS.socketsPerPrincipal);
	if (keys.length < needed) throw new Error(`Set ASTERRA_API_KEYS to the keys of ${needed} principals or more.`);

	const apis = keys.map((key) =>
		createClient({ baseUrl: origin, headers: () => ({ authorization: `Bearer ${key}` }) }),
	);
	const [owner, ...others] = apis as [(typeof apis)[number], ...typeof apis];
	const { item } = await owner.call("docs.create", {
		name: `Load ${new Date().toISOString()}`,
		markdown: Array.from({ length: total }, (_value, index) => `Client ${index}:`).join("\n\n"),
	});
	const clients: Client[] = [];
	try {
		for (const api of others) {
			const { principal } = await api.call("account.whoami", {});
			await owner.call("drive.share_item", { item_id: item.id, principal_id: principal.id, role: "editor" });
		}
		/** The times at which each client sent its changes, in order. */
		const sentAt = new Map<string, number[]>();
		const times: number[] = [];
		const url = new URL(docSocketPath(item.space_id, item.id), origin);
		url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
		for (let index = 0; index < total; index++) {
			/** The count of the changes that this client got from each other client. */
			const got = new Map<string, number>();
			clients.push(
				new Client(url, keys[index % keys.length] as string, index, (client, at) => {
					const nth = got.get(client) ?? 0;
					got.set(client, nth + 1);
					times.push(at - (sentAt.get(client)?.[nth] as number));
				}),
			);
		}
		await Promise.all(clients.map((client) => client.ready));

		const end = performance.now() + seconds * 1000;
		await Promise.all(
			clients.map(async (client) => {
				const sent: number[] = [];
				sentAt.set(client.id, sent);
				await sleep(Math.random() * DOC_SOCKET_LIMITS.batchIntervalMs);
				while (performance.now() < end && !client.failure) {
					const now = performance.now();
					sent.push(now);
					if (!client.type(" word")) sent.pop();
					await sleep(DOC_SOCKET_LIMITS.batchIntervalMs * (1 + Math.random() / 5));
				}
			}),
		);
		const batches = [...sentAt.values()].reduce((sum, sent) => sum + sent.length, 0);
		const wait = performance.now() + 10_000;
		const expected = batches * (total - 1);
		while (performance.now() < wait && (times.length < expected || clients.some((client) => !client.idle))) {
			await sleep(50);
		}
		const failures = clients.flatMap((client) => client.failure ?? []);
		const { content } = await owner.call("docs.get", { item_id: item.id });
		const same = clients.every((client) => client.content === JSON.stringify(docToContent(contentToDoc(content))));
		times.sort((a, b) => a - b);
		const at = (part: number) => Math.round(times[Math.floor((times.length - 1) * part)] ?? 0);
		console.log(`${total} clients sent ${batches} changes in ${seconds} seconds.`);
		console.log(`The other clients got ${times.length} of ${expected} changes.`);
		console.log(`Time to the other clients: p50 ${at(0.5)} ms, p95 ${at(0.95)} ms, p99 ${at(0.99)} ms.`);
		console.log(`Each client and docs.get have the same doc: ${same ? "yes" : "no"}.`);
		for (const failure of new Set(failures)) console.error(`A client failed: ${failure}`);
		if (failures.length > 0 || !same || times.length < expected || at(0.95) > target) process.exitCode = 1;
	} finally {
		for (const client of clients) client.close();
		await owner.call("drive.trash_items", { item_ids: [item.id] });
	}
}

try {
	await main();
} catch (error) {
	console.error(`load: ${error instanceof Error ? error.message : String(error)}`);
	process.exitCode = 1;
}

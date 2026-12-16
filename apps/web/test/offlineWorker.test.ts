import { WORKER_PATH_PREFIXES } from "@asterra/contracts";
import { describe, expect, it, vi } from "vitest";
import { BUILD_MANIFEST_PATH, type BuildManifest, sha256Hex } from "../src/offline/buildManifest.ts";
import {
	CACHE_PREFIX,
	type CacheStorageLike,
	createOfflineWorker,
	type FetchEventLike,
	type RequestLike,
} from "../src/offline/worker.ts";

// The service worker of offline mode (`apps/client/README.md` › The saved app). It must never answer a path that the
// Worker owns, keep only files with the right hash, keep the headers of the instance on the saved page, and give the
// build of the server when the server answers.

const ORIGIN = "https://work.example";
const CSP = "default-src 'self'; script-src 'self'";

function fakeCaches() {
	const stores = new Map<string, Map<string, Response>>();
	const storage: CacheStorageLike = {
		async open(name) {
			let store = stores.get(name);
			if (!store) {
				store = new Map();
				stores.set(name, store);
			}
			const own = store;
			return {
				async match(key) {
					return own.get(key)?.clone();
				},
				async put(key, response) {
					own.set(key, response);
				},
			};
		},
		async keys() {
			return [...stores.keys()];
		},
		async delete(name) {
			return stores.delete(name);
		},
	};
	return { storage, stores };
}

const encoder = new TextEncoder();
const page = (build: string, mark = "") =>
	`<!doctype html><html><head><script type="module" crossorigin src="${build}"></script></head><body>${mark}<div id="root" data-asterra-shell></div></body></html>`;

/** A server with one build. `files` are the bytes of each asset. */
async function server(build: string, files: Record<string, string>, override: Record<string, string> = {}) {
	const manifest: BuildManifest = {
		v: 1,
		build,
		files: await Promise.all(
			Object.entries(files).map(async ([path, text]) => ({ path, sha256: await sha256Hex(encoder.encode(text)) })),
		),
	};
	const responses: Record<string, () => Response> = {
		[BUILD_MANIFEST_PATH]: () => Response.json(manifest),
		"/": () => new Response(page(build), { headers: { "content-type": "text/html", "content-security-policy": CSP } }),
	};
	for (const [path, text] of Object.entries(files)) {
		responses[path] = () => new Response(override[path] ?? text, { headers: { "content-type": "text/javascript" } });
	}
	return responses;
}

function setup(responses: Record<string, () => Response>, options: { offline?: boolean; now?: number } = {}) {
	const { storage, stores } = fakeCaches();
	const state = { offline: options.offline ?? false, responses, now: options.now ?? 1000 };
	const fetch = vi.fn(async (request: RequestLike | string) => {
		if (state.offline) throw new TypeError("Failed to fetch");
		const path = typeof request === "string" ? request : new URL(request.url).pathname;
		const answer = state.responses[path] ?? state.responses["/"];
		if (!answer) return new Response("missing", { status: 404 });
		return answer();
	});
	const worker = createOfflineWorker({
		caches: storage,
		fetch,
		now: () => state.now,
		origin: ORIGIN,
		navigationWaitMs: 50,
	});
	async function request(path: string, init: Partial<RequestLike> = {}): Promise<Response | null> {
		let answered: Promise<Response> | null = null;
		const event: FetchEventLike = {
			request: { url: `${ORIGIN}${path}`, method: "GET", mode: "cors", ...init },
			respondWith(response) {
				answered = response;
			},
		};
		worker.onFetch(event);
		return answered === null ? null : await answered;
	}
	return { worker, fetch, stores, state, request };
}

const OLD = "/assets/index-old.js";
const NEW = "/assets/index-new.js";

describe("the service worker of offline mode", () => {
	it("answers no path that the Worker owns, and no request of a different origin or method", async () => {
		const sw = setup(await server(OLD, { [OLD]: "old" }));
		await sw.worker.sync(null);
		for (const prefix of WORKER_PATH_PREFIXES) {
			const path = prefix.endsWith("/") ? `${prefix}x` : prefix;
			expect(await sw.request(path, { mode: "navigate" }), path).toBeNull();
			expect(await sw.request(path), path).toBeNull();
		}
		expect(await sw.request("/mail", { method: "POST", mode: "navigate" })).toBeNull();
		expect(await sw.request("/robots.txt")).toBeNull();
		let other: Promise<Response> | null = null;
		sw.worker.onFetch({
			request: { url: "https://evil.example/assets/x.js", method: "GET", mode: "cors" },
			respondWith: (response) => {
				other = response;
			},
		});
		expect(other).toBeNull();
	});

	it("keeps no file with a wrong hash, and a build with a missing file is not complete", async () => {
		const files = { [OLD]: "old", "/assets/chunk-a.js": "a" };
		const sw = setup(await server(OLD, files, { "/assets/chunk-a.js": "changed bytes" }));
		expect(await sw.worker.sync(null)).toEqual({ build: OLD, complete: false });
		const cache = sw.stores.get(CACHE_PREFIX + OLD);
		expect([...(cache?.keys() ?? [])]).toEqual([OLD]);
		// With no complete build, a navigation with no network fails as a page of the webview, not as a saved page.
		sw.state.offline = true;
		await expect(sw.request("/mail", { mode: "navigate" })).rejects.toThrow(TypeError);
	});

	it("gives the saved page with the headers of the instance when the network fails", async () => {
		const sw = setup(await server(OLD, { [OLD]: "old" }));
		expect(await sw.worker.sync(null)).toEqual({ build: OLD, complete: true });
		sw.state.offline = true;
		const saved = await sw.request("/mail/inbox", { mode: "navigate" });
		expect(saved?.headers.get("content-security-policy")).toBe(CSP);
		expect(await saved?.text()).toContain(OLD);
		const asset = await sw.request(OLD);
		expect(await asset?.text()).toBe("old");
	});

	it("gives the build of the server when it answers, also with an older saved build", async () => {
		const sw = setup(await server(OLD, { [OLD]: "old" }), { now: 1000 });
		await sw.worker.sync(null);
		sw.state.responses = await server(NEW, { [NEW]: "new" });
		const served = await sw.request("/", { mode: "navigate" });
		expect(await served?.text()).toContain(NEW);
		// The new build goes next to the build of the open page. A start with no network takes the newest.
		sw.state.now = 2000;
		expect(await sw.worker.sync(OLD)).toEqual({ build: NEW, complete: true });
		expect([...sw.stores.keys()].sort()).toEqual([CACHE_PREFIX + NEW, CACHE_PREFIX + OLD]);
		sw.state.offline = true;
		expect(await (await sw.request("/", { mode: "navigate" }))?.text()).toContain(NEW);
		// When no page runs the old build, a sync removes it.
		sw.state.offline = false;
		await sw.worker.sync(NEW);
		expect([...sw.stores.keys()]).toEqual([CACHE_PREFIX + NEW]);
	});

	it("keeps nothing while the page and the list of the server are of different builds", async () => {
		const responses = await server(NEW, { [NEW]: "new" });
		responses["/"] = () => new Response(page(OLD), { headers: { "content-type": "text/html" } });
		const sw = setup(responses);
		expect(await sw.worker.sync(null)).toEqual({ build: NEW, complete: false });
		expect(sw.stores.size).toBe(0);
	});
});

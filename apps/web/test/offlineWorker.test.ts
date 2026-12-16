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
// page and the files of the server when the server answers.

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
				async delete(key) {
					return own.delete(key);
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
	const state = { offline: options.offline ?? false, hung: false, responses, now: options.now ?? 1000 };
	const fetch = vi.fn(async (request: RequestLike | string) => {
		if (state.offline) throw new TypeError("Failed to fetch");
		// A network that gives no answer and no failure.
		if (state.hung) return new Promise<Response>(() => {});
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
		// The server removed the file of the old build, and answers with the page of the app. The open page of the
		// old build gets the kept file.
		sw.state.offline = false;
		expect(await (await sw.request(OLD))?.text()).toBe("old");
		// When no page runs the old build, a sync removes it. The answer of the server then goes to the page.
		await sw.worker.sync(NEW);
		expect([...sw.stores.keys()]).toEqual([CACHE_PREFIX + NEW]);
		expect(await (await sw.request(OLD))?.text()).toContain(NEW);
	});

	it("gives the file of the server while the server answers, also when a script changed the caches", async () => {
		const sw = setup(await server(OLD, { [OLD]: "old" }));
		await sw.worker.sync(null);
		// A script of the page changes a kept file. It also writes a cache with its own mark, list, page and file.
		sw.stores.get(CACHE_PREFIX + OLD)?.set(OLD, new Response("changed in the cache"));
		const forged: BuildManifest = { v: 1, build: NEW, files: [{ path: OLD, sha256: "0".repeat(64) }] };
		sw.stores.set(
			CACHE_PREFIX + NEW,
			new Map([
				[BUILD_MANIFEST_PATH, Response.json({ manifest: forged, saved_at: 9_000_000 })],
				["/", new Response(page(NEW, "changed page"), { headers: { "content-type": "text/html" } })],
				[OLD, new Response("changed in the cache")],
			]),
		);
		expect(await (await sw.request(OLD))?.text()).toBe("old");
		expect(await (await sw.request("/", { mode: "navigate" }))?.text()).not.toContain("changed page");
		// An error of the server for a file is not the file. The cache answers then, as it does with no network.
		sw.state.responses[OLD] = () => new Response("down", { status: 503 });
		expect(await (await sw.request(OLD))?.text()).toBe("changed in the cache");
	});

	it("keeps nothing while the page and the list of the server are of different builds", async () => {
		const responses = await server(NEW, { [NEW]: "new" });
		responses["/"] = () => new Response(page(OLD), { headers: { "content-type": "text/html" } });
		const sw = setup(responses);
		expect(await sw.worker.sync(null)).toEqual({ build: NEW, complete: false });
		expect(sw.stores.size).toBe(0);
	});

	it("gives the saved page and a kept file when the network gives no answer in the wait time", async () => {
		const sw = setup(await server(OLD, { [OLD]: "old" }));
		await sw.worker.sync(null);
		sw.state.hung = true;
		const saved = await sw.request("/mail/inbox", { mode: "navigate" });
		expect(await saved?.text()).toContain(OLD);
		expect(await (await sw.request(OLD))?.text()).toBe("old");
	});

	it("a sync examines each kept file again, and replaces a file and a page that changed in the cache", async () => {
		const chunk = "/assets/chunk-a.js";
		const sw = setup(await server(OLD, { [OLD]: "old", [chunk]: "a" }));
		await sw.worker.sync(null);
		const cache = sw.stores.get(CACHE_PREFIX + OLD);
		// A script of the page can write to the cache. The mark of the complete build stays.
		cache?.set(chunk, new Response("changed in the cache"));
		cache?.set("/", new Response(page(OLD, "changed page"), { headers: { "content-type": "text/html" } }));
		expect(await sw.worker.sync(OLD)).toEqual({ build: OLD, complete: true });
		expect(await (await sw.request(chunk))?.text()).toBe("a");
		sw.state.offline = true;
		expect(await (await sw.request("/", { mode: "navigate" }))?.text()).not.toContain("changed page");

		// When the server does not give the right file, the build is not complete and gives no saved page.
		sw.state.offline = false;
		cache?.set(chunk, new Response("changed in the cache"));
		sw.state.responses[chunk] = () => new Response("missing", { status: 404 });
		expect(await sw.worker.sync(OLD)).toEqual({ build: OLD, complete: false });
		sw.state.offline = true;
		await expect(sw.request("/", { mode: "navigate" })).rejects.toThrow(TypeError);
		await expect(sw.request(chunk)).rejects.toThrow(TypeError);
	});

	it("answers a file only from a complete build that has the file in its list", async () => {
		const sw = setup(await server(OLD, { [OLD]: "old" }));
		// A cache with the prefix of offline mode, but no mark: no sync made it.
		sw.stores.set(`${CACHE_PREFIX}/assets/index-other.js`, new Map([[OLD, new Response("not from a sync")]]));
		await sw.worker.sync(null);
		// A sync that did not complete deletes no other cache, so the cache with no mark can stay.
		sw.stores.set(`${CACHE_PREFIX}/assets/index-other.js`, new Map([[OLD, new Response("not from a sync")]]));
		// A file in the cache of the complete build that its list does not have.
		sw.stores.get(CACHE_PREFIX + OLD)?.set("/assets/extra.js", new Response("not in the list"));
		sw.state.responses["/assets/extra.js"] = () => new Response("from the server");
		// With the network, the server answers the two files.
		expect(await (await sw.request(OLD))?.text()).toBe("old");
		expect(await (await sw.request("/assets/extra.js"))?.text()).toBe("from the server");
		// With no network, only the file of the complete build that its list has gets an answer.
		sw.state.offline = true;
		expect(await (await sw.request(OLD))?.text()).toBe("old");
		await expect(sw.request("/assets/extra.js")).rejects.toThrow(TypeError);
	});

	it("keeps a file without the headers of the transfer", async () => {
		const responses = await server(OLD, { [OLD]: "old" });
		// The network gives decoded bytes, with the headers of the compressed transfer.
		responses[OLD] = () =>
			new Response("old", {
				headers: { "content-type": "text/javascript", "content-encoding": "br", "content-length": "2" },
			});
		const sw = setup(responses);
		expect(await sw.worker.sync(null)).toEqual({ build: OLD, complete: true });
		sw.state.offline = true;
		const saved = await sw.request(OLD);
		expect(await saved?.text()).toBe("old");
		expect(saved?.headers.get("content-encoding")).toBeNull();
		expect(saved?.headers.get("content-length")).toBeNull();
		expect(saved?.headers.get("content-type")).toBe("text/javascript");
	});
});

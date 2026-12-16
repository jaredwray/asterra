import { isAppPath, isWorkerPath } from "@asterra/contracts/app-paths";
import { entryScriptOf } from "../lib/newVersion.ts";
import { BUILD_MANIFEST_PATH, type BuildManifest, parseBuildManifest, sha256Hex } from "./buildManifest.ts";

// The logic of the service worker of offline mode (`apps/client/README.md` › The saved app). `sw.ts` binds it to
// the worker scope. It takes the APIs that it uses as arguments, so apps/web/test runs it with fakes.
//
// - It answers only a navigation to a page of the app and a file under `/assets/`. It never answers a path that
//   the Worker owns (`isWorkerPath`), so it keeps no content of a person and no credential.
// - It keeps a file only when its bytes match the hash of the file list. Each sync examines each kept file again,
//   because a script of the page can write to a cache.
// - It keeps one cache for each build. The list goes in last, as the mark of a complete build.
// - It answers a file only from a complete build, and only when the list of that build has the file.

/** The prefix of the name of each cache of offline mode. */
export const CACHE_PREFIX = "asterra-app:";

/** A navigation waits this long for the server. Then the worker gives the saved page. */
export const NAVIGATION_WAIT_MS = 3_000;

/** The number of files that a sync downloads at one time. */
const PARALLEL = 6;

/** The key of the page in the cache of a build. */
const PAGE_KEY = "/";

export interface CacheLike {
	match(key: string): Promise<Response | undefined>;
	put(key: string, response: Response): Promise<void>;
	delete(key: string): Promise<boolean>;
}

export interface CacheStorageLike {
	open(name: string): Promise<CacheLike>;
	keys(): Promise<string[]>;
	delete(name: string): Promise<boolean>;
}

/** The fields of a request that the worker reads. */
export interface RequestLike {
	url: string;
	method: string;
	mode: string;
}

export interface FetchEventLike {
	request: RequestLike;
	respondWith(response: Promise<Response>): void;
}

export interface MessageEventLike {
	data: unknown;
	ports: readonly { postMessage(message: unknown): void }[];
	waitUntil(promise: Promise<unknown>): void;
}

export interface WorkerDeps {
	caches: CacheStorageLike;
	/** The network. `request` is the request of the event, or a path of the origin. */
	fetch(request: RequestLike | string, init?: RequestInit): Promise<Response>;
	now(): number;
	/** The origin of the worker. */
	origin: string;
	/** The time that a navigation waits for the server. */
	navigationWaitMs?: number;
}

/** The answer of a sync. `complete` is true when each file of the build of the server is on the device. */
export interface SyncResult {
	build: string | null;
	complete: boolean;
}

/** The mark of a complete build. */
interface BuildMark {
	manifest: BuildManifest;
	saved_at: number;
}

/** The message that asks for a sync. `keep` is the build of the page that asks: its files stay. */
export interface SyncMessage {
	type: "asterra-offline-sync";
	keep: string | null;
}

/** The headers that describe the transfer of a file, not its bytes. A kept file has decoded bytes. */
const TRANSFER_HEADERS = ["content-encoding", "content-length", "transfer-encoding"];

/** The headers of the instance for a kept file, without the headers of the transfer. */
function savedHeaders(from: Headers): Headers {
	const headers = new Headers(from);
	for (const name of TRANSFER_HEADERS) headers.delete(name);
	return headers;
}

export function createOfflineWorker(deps: WorkerDeps) {
	const waitMs = deps.navigationWaitMs ?? NAVIGATION_WAIT_MS;

	async function buildCaches(): Promise<string[]> {
		return (await deps.caches.keys()).filter((name) => name.startsWith(CACHE_PREFIX));
	}

	async function markOf(name: string): Promise<BuildMark | null> {
		const response = await (await deps.caches.open(name)).match(BUILD_MANIFEST_PATH);
		if (!response) return null;
		try {
			const mark = (await response.json()) as BuildMark;
			const manifest = parseBuildManifest(mark.manifest);
			return manifest && typeof mark.saved_at === "number" ? { manifest, saved_at: mark.saved_at } : null;
		} catch {
			return null;
		}
	}

	/** The page of the newest complete build, or undefined. */
	async function savedPage(): Promise<Response | undefined> {
		let newest: { name: string; savedAt: number } | null = null;
		for (const name of await buildCaches()) {
			const mark = await markOf(name);
			if (mark && (newest === null || mark.saved_at > newest.savedAt)) newest = { name, savedAt: mark.saved_at };
		}
		if (!newest) return undefined;
		return (await deps.caches.open(newest.name)).match(PAGE_KEY);
	}

	/**
	 * A file of a build: from the cache of a complete build that has the file in its list, else from the network.
	 * A cache with no mark, and a file that no list has, did not pass the check of a sync.
	 */
	async function asset(request: RequestLike, path: string): Promise<Response> {
		for (const name of await buildCaches()) {
			const mark = await markOf(name);
			if (!mark?.manifest.files.some((file) => file.path === path)) continue;
			const saved = await (await deps.caches.open(name)).match(path);
			if (saved) return saved;
		}
		return deps.fetch(request);
	}

	/** The network first. With no answer in `waitMs`, or a network failure, the saved page. */
	async function navigation(request: RequestLike): Promise<Response> {
		const network = deps.fetch(request);
		const saved = await savedPage();
		if (!saved) return network;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<"late">((resolve) => {
			timer = setTimeout(() => resolve("late"), waitMs);
		});
		try {
			const first = await Promise.race([network, late]);
			return first === "late" ? saved : first;
		} catch {
			return saved;
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * Keeps one file of the list. Returns true when the cache has it with the right hash. It examines a file that
	 * the cache has already, and downloads the file again when the hash is wrong.
	 */
	async function keepFile(cache: CacheLike, file: BuildManifest["files"][number]): Promise<boolean> {
		try {
			const saved = await cache.match(file.path);
			if (saved && (await sha256Hex(new Uint8Array(await saved.arrayBuffer()))) === file.sha256) return true;
			const response = await deps.fetch(file.path);
			if (response.status !== 200) return false;
			const bytes = new Uint8Array(await response.arrayBuffer());
			if ((await sha256Hex(bytes)) !== file.sha256) return false;
			await cache.put(file.path, new Response(bytes, { status: 200, headers: savedHeaders(response.headers) }));
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Keeps the build that the server serves now. Then it deletes each other build, but the build `keep` of the page
	 * that asks: the open page still loads its chunks from it.
	 */
	async function sync(keep: string | null): Promise<SyncResult> {
		let manifest: BuildManifest | null;
		let page: Response;
		try {
			const list = await deps.fetch(BUILD_MANIFEST_PATH, { cache: "no-store" });
			manifest = list.ok ? parseBuildManifest(await list.json()) : null;
			if (!manifest) return { build: null, complete: false };
			page = await deps.fetch(PAGE_KEY, { cache: "no-store", headers: { accept: "text/html" } });
		} catch {
			return { build: null, complete: false };
		}
		// During a deploy, the page and the list can be of different builds. Keep nothing then.
		const html = await page.clone().text();
		if (page.status !== 200 || entryScriptOf(html) !== manifest.build) {
			return { build: manifest.build, complete: false };
		}
		const name = CACHE_PREFIX + manifest.build;
		const cache = await deps.caches.open(name);
		// A mark from an earlier sync does not make the build complete: each sync examines each file again.
		const queue = [...manifest.files];
		const results: boolean[] = [];
		await Promise.all(
			Array.from({ length: PARALLEL }, async () => {
				for (let file = queue.shift(); file; file = queue.shift()) results.push(await keepFile(cache, file));
			}),
		);
		const complete = results.every(Boolean);
		if (complete) {
			// The page and the mark come from this sync, so an earlier page in the cache does not stay.
			await cache.put(PAGE_KEY, page);
			const mark: BuildMark = { manifest, saved_at: deps.now() };
			await cache.put(BUILD_MANIFEST_PATH, Response.json(mark));
		} else {
			// A build with a wrong or missing file is not complete, so it gives no saved page.
			await cache.delete(BUILD_MANIFEST_PATH);
		}
		const keepNames = new Set([name, ...(keep ? [CACHE_PREFIX + keep] : [])]);
		for (const other of await buildCaches()) {
			// An older complete build stays until the new one is complete: a start with no network needs one.
			if (!keepNames.has(other) && complete) await deps.caches.delete(other);
		}
		return { build: manifest.build, complete };
	}

	return {
		sync,
		savedPage,
		onFetch(event: FetchEventLike): void {
			const { request } = event;
			if (request.method !== "GET") return;
			const url = new URL(request.url);
			if (url.origin !== deps.origin || isWorkerPath(url.pathname)) return;
			if (url.pathname.startsWith("/assets/")) {
				event.respondWith(asset(request, url.pathname));
				return;
			}
			if (request.mode === "navigate" && isAppPath(url.pathname)) event.respondWith(navigation(request));
		},
		onMessage(event: MessageEventLike): void {
			const data = event.data as Partial<SyncMessage> | null;
			const port = event.ports[0];
			if (data?.type !== "asterra-offline-sync" || !port) return;
			const keep = typeof data.keep === "string" ? data.keep : null;
			event.waitUntil(sync(keep).then((result) => port.postMessage(result)));
		},
	};
}

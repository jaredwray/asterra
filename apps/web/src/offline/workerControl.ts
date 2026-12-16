import { OFFLINE_WORKER_PATH } from "./buildManifest.ts";
import { CACHE_PREFIX, type SyncMessage, type SyncResult } from "./worker.ts";

// The page side of the service worker of offline mode: register it, remove it with its files, and ask it to keep
// the build of the server. The worker of chat push has its own scope (`/chat-push/<principal id>/`), and nothing
// here changes it.

/** A sync of a large build on a slow network can take this long. Then the page stops to wait. */
const SYNC_WAIT_MS = 5 * 60_000;

export interface WorkerControl {
	/** True when this webview has service workers. iOS has none without App-Bound Domains. */
	supported(): boolean;
	register(): Promise<void>;
	/** Removes the worker of the root scope and each cache of offline mode. */
	remove(): Promise<void>;
	/** Asks the worker to keep the build of the server. `keep` is the build of this page. Null when it cannot. */
	sync(keep: string | null): Promise<SyncResult | null>;
}

const rootScope = () => new URL("/", location.origin).href;

async function rootRegistration(): Promise<ServiceWorkerRegistration | undefined> {
	if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return undefined;
	const registration = await navigator.serviceWorker.getRegistration(rootScope());
	// `getRegistration` gives the registration with the longest scope that matches. Only the root scope is ours.
	return registration?.scope === rootScope() ? registration : undefined;
}

async function activeWorker(registration: ServiceWorkerRegistration): Promise<ServiceWorker | null> {
	if (registration.active) return registration.active;
	const worker = registration.installing ?? registration.waiting;
	if (!worker) return null;
	return new Promise((resolve) => {
		const changed = () => {
			if (worker.state !== "activated" && worker.state !== "redundant") return;
			worker.removeEventListener("statechange", changed);
			resolve(worker.state === "activated" ? worker : null);
		};
		worker.addEventListener("statechange", changed);
		changed();
	});
}

/** The control of the real service worker. */
export function browserWorkerControl(): WorkerControl {
	return {
		supported: () => typeof navigator !== "undefined" && "serviceWorker" in navigator,
		async register() {
			if (!("serviceWorker" in navigator)) return;
			await navigator.serviceWorker.register(OFFLINE_WORKER_PATH, { scope: "/" });
		},
		async remove() {
			const registration = await rootRegistration().catch(() => undefined);
			await registration?.unregister().catch(() => false);
			if (typeof caches === "undefined") return;
			for (const name of await caches.keys()) {
				if (name.startsWith(CACHE_PREFIX)) await caches.delete(name);
			}
		},
		async sync(keep) {
			const registration = await rootRegistration();
			const worker = registration && (await activeWorker(registration));
			if (!worker) return null;
			const channel = new MessageChannel();
			const answer = new Promise<SyncResult | null>((resolve) => {
				const timer = setTimeout(() => resolve(null), SYNC_WAIT_MS);
				channel.port1.onmessage = (event: MessageEvent<SyncResult>) => {
					clearTimeout(timer);
					resolve(event.data);
				};
			});
			const message: SyncMessage = { type: "asterra-offline-sync", keep };
			worker.postMessage(message, [channel.port2]);
			return answer;
		},
	};
}

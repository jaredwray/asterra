// The service worker of offline mode, at `/offline-sw.js` with the scope `/`. The build makes it a script with no
// import (`build/offlinePlugin.ts`). The web app registers it only while offline mode is on, in the Asterra app.
// The logic is in `worker.ts`.
import { createOfflineWorker, type FetchEventLike, type MessageEventLike } from "./worker.ts";

interface ExtendableEvent {
	waitUntil(promise: Promise<unknown>): void;
}

interface WorkerScope {
	location: { origin: string };
	skipWaiting(): Promise<void>;
	clients: { claim(): Promise<void> };
	addEventListener(type: "install" | "activate", listener: (event: ExtendableEvent) => void): void;
	addEventListener(type: "fetch", listener: (event: FetchEventLike) => void): void;
	addEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
}

const scope = self as unknown as WorkerScope;

const worker = createOfflineWorker({
	caches,
	fetch: (request, init) => fetch(request as Request | string, init),
	now: () => Date.now(),
	origin: scope.location.origin,
});

scope.addEventListener("install", (event) => event.waitUntil(scope.skipWaiting()));
scope.addEventListener("activate", (event) => event.waitUntil(scope.clients.claim()));
scope.addEventListener("fetch", (event) => worker.onFetch(event));
scope.addEventListener("message", (event) => worker.onMessage(event));

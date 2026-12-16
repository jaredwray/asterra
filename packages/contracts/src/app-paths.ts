// The paths of the web app. The web app and the dock Worker share this list: the web app shows a page
// only under these segments, and the Worker answers each other path with the status 404.

/**
 * The first segment of each path of the web app. `/` is also a path of the web app. A new page with a new
 * first segment needs its segment here: without it, the web app shows the "not found" page for its path.
 */
const APP_PATH_SEGMENTS = [
	"activity",
	"admin",
	"calendar",
	"chat",
	"connect",
	"docs",
	"drive",
	"invite",
	"mail",
	"meet",
	"people",
	"settings",
	"sheets",
] as const;

/** True for `/` and for a path whose first segment is in `APP_PATH_SEGMENTS`. A bad percent escape gives false. */
export function isAppPath(pathname: string): boolean {
	const first = pathname.split("/").find((part) => part !== "");
	if (first === undefined) return true;
	try {
		return (APP_PATH_SEGMENTS as readonly string[]).includes(decodeURIComponent(first));
	} catch {
		return false;
	}
}

/**
 * Path prefixes the dock Worker owns. Under these prefixes the Worker answers, and a path without a route gets a
 * `404` problem document. The dock and the service worker of offline mode share this list: the service worker
 * never answers a request under these prefixes, so it keeps no content of a person and no credential.
 */
export const WORKER_PATH_PREFIXES = [
	"/healthz",
	"/api/",
	"/mcp",
	"/oauth/",
	"/.well-known/",
	"/auth/",
	"/ws/",
	"/blob/",
	"/dl/",
	"/hooks/",
] as const;

/** True when the Worker answers this path itself, so it must never fall back to the SPA or to a saved copy. */
export function isWorkerPath(pathname: string): boolean {
	return WORKER_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

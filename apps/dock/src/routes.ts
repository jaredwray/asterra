import { isAppPath } from "@asterra/contracts";

/**
 * Path prefixes the Worker owns. Under these prefixes the Hono app answers, and a path without a route gets a
 * `404` problem document. Each other path gets a static file, or the shell of the SPA (`shellOrNotFound`).
 *
 * `wrangler.jsonc` runs the Worker first for each path but `/assets/*` (`assets.run_worker_first`), so a
 * browser navigation reaches this code. `test/config.test.ts` checks it.
 */
const WORKER_PREFIXES = [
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

/** True when the Worker answers this path itself, so it must never fall back to the SPA. */
export function isWorkerPath(pathname: string): boolean {
	return WORKER_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

/**
 * The answer of the static assets for a path that the Worker does not own. The assets give the shell of the SPA,
 * with the status 200, for each path without a static file. For a path of the web app, that is the page. For each
 * other path the shell gets the status 404: the web app shows "not found" there, also to a visitor who is not
 * signed in, and a client that reads only the status learns that the path has no page. A static file, a redirect and a `304` stay as they are.
 */
export function shellOrNotFound(pathname: string, response: Response): Response {
	if (isAppPath(pathname) || response.status !== 200) return response;
	if (!(response.headers.get("content-type") ?? "").startsWith("text/html")) return response;
	return new Response(response.body, { status: 404, headers: response.headers });
}

/**
 * The redirect of a request to an alias host of the instance (an earlier host, for example), or null. The
 * alias host serves no content of its own, so the instance keeps one origin. 308 keeps the method and the
 * body. `no-store` keeps a browser from a permanent copy, so the operator can change the hosts again.
 */
export function aliasRedirect(request: Request, env: Pick<Env, "ASTERRA_HOSTNAME" | "ASTERRA_HOSTNAME_ALIASES">) {
	const aliases = env.ASTERRA_HOSTNAME_ALIASES;
	const host = env.ASTERRA_HOSTNAME;
	if (!aliases || !host) return null;
	// The URL parser gives the host in lowercase, and the CLI stores lowercase hosts separated by "," only.
	const url = new URL(request.url);
	if (!aliases.split(",").includes(url.hostname)) return null;
	// Set the path and the query on the URL of the host. As a relative URL, a path that starts with "//" changes the host.
	const target = new URL(`https://${host}`);
	target.pathname = url.pathname;
	target.search = url.search;
	return new Response(null, { status: 308, headers: { location: target.href, "cache-control": "no-store" } });
}

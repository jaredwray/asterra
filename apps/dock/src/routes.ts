/**
 * Path prefixes the Worker owns. Every other path belongs to the SPA.
 *
 * `wrangler.jsonc` lists the same prefixes in `assets.run_worker_first`, as `<prefix>*`, because
 * browser navigations otherwise go straight to static assets. ``test/config.test.ts` keeps the two in sync.
 */
export const WORKER_PREFIXES = [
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

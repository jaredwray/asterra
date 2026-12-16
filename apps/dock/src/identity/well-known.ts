import { WELL_KNOWN_ASTERRA_PATH, WellKnownAsterra } from "@asterra/contracts";
import type { Hono } from "hono";
import type { AppEnv } from "../app.ts";

/**
 * `GET /.well-known/asterra`: public protocol metadata. The Asterra app reads it to check that a host is an
 * Asterra instance before it saves the host (`apps/client/README.md` › `/.well-known/asterra`).
 *
 * It reads no credential and sets no cookie, so the app mounts it before the session middleware. It gives
 * capability levels, not the version, and no name or logo of the organization. An alias host never reaches it:
 * `aliasRedirect` answers 308 to the same path on the canonical host first.
 */
export function mountWellKnown(app: Hono<AppEnv>): void {
	app.get(WELL_KNOWN_ASTERRA_PATH, (c) => {
		const body = WellKnownAsterra.parse({
			product: "asterra",
			host: c.env.ASTERRA_HOSTNAME ?? new URL(c.req.url).hostname,
			api: 1,
			capabilities: { native_bridge: 1, offline: 1 },
		});
		return c.json(body, 200, {
			"access-control-allow-origin": "*",
			"cache-control": "public, max-age=300",
		});
	});
}

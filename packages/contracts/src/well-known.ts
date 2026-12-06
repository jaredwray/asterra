import { z } from "./zod.ts";

/**
 * `GET /.well-known/asterra` on the dock host: public protocol metadata. The Asterra app reads it to check that
 * a host is an Asterra instance before it saves the host (`apps/client/README.md` › `/.well-known/asterra`).
 *
 * It is not an operation and has no MCP tool, as the `/.well-known/oauth-*` documents. It gives capability
 * levels, not the exact version, and no name, logo or policy of the organization.
 */
export const WELL_KNOWN_ASTERRA_PATH = "/.well-known/asterra";

export const WellKnownAsterra = z.object({
	product: z.literal("asterra"),
	/** The canonical hostname of the dock. The app saves the host only when this is the hostname of the final URL. */
	host: z.string().min(1).max(253),
	/** The level of the public API. */
	api: z.literal(1),
	/** A level for each capability. A later instance can add a capability. */
	capabilities: z.object({ native_bridge: z.literal(1) }).catchall(z.number().int().nonnegative()),
});
export type WellKnownAsterra = z.infer<typeof WellKnownAsterra>;

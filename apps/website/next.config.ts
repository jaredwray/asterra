import { readFileSync } from "node:fs";
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";
import type { NextConfig } from "next";
import { commonHeaders, isIndexable, NEXT_CSP } from "./src/lib/security-headers.ts";

/**
 * The numbers of the operation registry, from scripts/build-content.ts. Next inlines them into the pages at build
 * time. Without the file (for example in `next typegen`), they stay unset, and src/lib/registry-stats.ts stops a
 * page build that needs them.
 */
function registryEnv(): Record<string, string> {
	try {
		const stats = JSON.parse(readFileSync(new URL("./.generated/registry-stats.json", import.meta.url), "utf8")) as {
			operations: number;
			agentOperations: number;
		};
		return {
			ASTERRA_OPERATION_COUNT: String(stats.operations),
			ASTERRA_AGENT_OPERATION_COUNT: String(stats.agentOperations),
		};
	} catch {
		return {};
	}
}

const nextConfig: NextConfig = {
	env: registryEnv(),
	poweredByHeader: false,
	reactStrictMode: true,
	// scripts/build-content.ts writes the AVIF and WebP variants of each picture. The Worker resizes nothing.
	images: { unoptimized: true },
	// These headers apply to the Next routes only. The static assets (docs, changelog, pictures) get their
	// headers from public/_headers.
	async headers() {
		return [
			{
				source: "/:path*",
				headers: [{ key: "Content-Security-Policy", value: NEXT_CSP }, ...commonHeaders(isIndexable())],
			},
		];
	},
};

export default nextConfig;

// `next dev` gets the local bindings of wrangler.jsonc (D1, send_email, the rate limit).
initOpenNextCloudflareForDev();

import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";
import type { NextConfig } from "next";
import { commonHeaders, isIndexable, NEXT_CSP } from "./src/lib/security-headers.ts";

const nextConfig: NextConfig = {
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

// The entry of the Worker. The download routes (src/download/route.ts) answer first. The handler that
// `opennextjs-cloudflare build` writes answers each other path. This file always exists, so `wrangler types`
// writes the same worker-configuration.d.ts before and after a build.
// biome-ignore lint/suspicious/noTsIgnore: the reason is in the next line.
// @ts-ignore: .open-next/worker.js exists only after the build. With @ts-expect-error, the check fails after a build.
import openNext from "./.open-next/worker.js";
import { bundledManifest, handleDownload } from "./src/download/route.ts";

type NextHandler = { fetch(request: Request, env: CloudflareEnv, ctx: ExecutionContext): Promise<Response> };

export default {
	async fetch(request, env, ctx) {
		return (
			(await handleDownload(request, env, bundledManifest())) ?? (openNext as NextHandler).fetch(request, env, ctx)
		);
	},
} satisfies ExportedHandler<CloudflareEnv>;

import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import staticAssetsIncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";

// All pages are static. The prerendered pages come from the static assets, so the Worker needs no R2 bucket,
// no KV namespace and no queue.
export default defineCloudflareConfig({
	incrementalCache: staticAssetsIncrementalCache,
});

import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { NewsletterDeps } from "./handlers.ts";

/** The secrets of the Worker. They are not in wrangler.jsonc, so `wrangler types` does not list them. */
type Secrets = { NEWSLETTER_SECRET?: string; TURNSTILE_SECRET_KEY?: string };

/** Builds the dependencies of the newsletter handlers from the bindings of the Worker. */
export function newsletterDeps(): NewsletterDeps {
	const env = getCloudflareContext().env as CloudflareEnv & Secrets;
	return {
		db: env.DB,
		email: env.EMAIL,
		limiter: env.SUBSCRIBE_LIMIT,
		secret: env.NEWSLETTER_SECRET,
		turnstileSecret: env.TURNSTILE_SECRET_KEY || undefined,
		turnstileSiteKey: env.TURNSTILE_SITE_KEY || undefined,
		siteUrl: env.SITE_URL,
		from: env.NEWSLETTER_FROM,
		now: Date.now,
		fetch: (input, init) => fetch(input, init),
	};
}

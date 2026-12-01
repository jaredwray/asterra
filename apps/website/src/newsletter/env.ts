import { getCloudflareContext } from "@opennextjs/cloudflare";
import { guarded, type NewsletterDeps } from "./handlers.ts";
import { mongoMirror } from "./mongo.ts";

/** The secrets of the Worker. They are not in wrangler.jsonc, so `wrangler types` does not list them. */
type Secrets = { CRON_SECRET?: string; TURNSTILE_SECRET_KEY?: string; MONGODB_URI?: string };

/** Builds the dependencies of the newsletter handlers from the bindings of the Worker. */
export function newsletterDeps(): NewsletterDeps {
	const env = getCloudflareContext().env as CloudflareEnv & Secrets;
	return {
		db: env.DB,
		mirror: env.MONGODB_URI ? mongoMirror(env.MONGODB_URI) : undefined,
		email: env.EMAIL,
		limiter: env.SUBSCRIBE_LIMIT,
		secret: env.CRON_SECRET,
		turnstileSecret: env.TURNSTILE_SECRET_KEY || undefined,
		turnstileSiteKey: env.TURNSTILE_SITE_KEY || undefined,
		siteUrl: env.SITE_URL,
		from: env.NEWSLETTER_FROM,
		now: Date.now,
		fetch: (input, init) => fetch(input, init),
	};
}

/**
 * Runs a newsletter handler with the dependencies of the Worker. The connection to MongoDB, if the request opened
 * one, closes after the answer.
 */
export function runNewsletter(handler: (deps: NewsletterDeps) => Promise<Response>): Promise<Response> {
	return guarded(async () => {
		const deps = newsletterDeps();
		try {
			return await handler(deps);
		} finally {
			const close = deps.mirror?.close().catch((cause: unknown) => {
				console.error("newsletter: the MongoDB close failed", cause instanceof Error ? cause.message : String(cause));
			});
			if (close) getCloudflareContext().ctx.waitUntil(close);
		}
	});
}

import { getCloudflareContext } from "@opennextjs/cloudflare";
import { type FeedbackDeps, guarded } from "./handlers.ts";

/** The secrets of the Worker. They are not in wrangler.jsonc, so `wrangler types` does not list them. */
type Secrets = { CRON_SECRET?: string; TURNSTILE_SECRET_KEY?: string; FEEDBACK_ADMIN_TOKEN?: string };

/** Builds the dependencies of the feedback handlers from the bindings of the Worker. */
export function feedbackDeps(): FeedbackDeps {
	const env = getCloudflareContext().env as CloudflareEnv & Secrets;
	return {
		db: env.DB,
		limiter: env.FEEDBACK_LIMIT,
		voteLimiter: env.VOTE_LIMIT,
		secret: env.CRON_SECRET,
		adminToken: env.FEEDBACK_ADMIN_TOKEN || undefined,
		turnstileSecret: env.TURNSTILE_SECRET_KEY || undefined,
		turnstileSiteKey: env.TURNSTILE_SITE_KEY || undefined,
		siteUrl: env.SITE_URL,
		now: Date.now,
		fetch: (input, init) => fetch(input, init),
	};
}

/** Runs a feedback handler with the dependencies of the Worker. */
export function runFeedback(handler: (deps: FeedbackDeps) => Promise<Response> | Response): Promise<Response> {
	return guarded(async () => await handler(feedbackDeps()));
}

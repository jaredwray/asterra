import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach } from "vitest";

// The same migrations that `wrangler d1 migrations apply` runs on deploy.
const testEnv = env as unknown as { DB: D1Database; TEST_MIGRATIONS: D1Migration[] };
await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);

beforeEach(async () => {
	await testEnv.DB.batch([
		testEnv.DB.prepare("DELETE FROM newsletter_subscribers"),
		testEnv.DB.prepare("DELETE FROM feedback_votes"),
		testEnv.DB.prepare("DELETE FROM feedback_posts"),
	]);
});

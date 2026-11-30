import { defineConfig, devices } from "@playwright/test";

const PORT = 8788;
// A state folder of its own: the run applies the migrations to it and does not touch the state of `pnpm preview`.
const STATE = ".wrangler/e2e-state";

// The smoke tests run against the built Worker in `wrangler dev`. Run `pnpm build:worker` first.
export default defineConfig({
	testDir: "./e2e",
	fullyParallel: true,
	// A retry hides a test that fails some of the time. Such a test is a defect to fix.
	retries: 0,
	forbidOnly: Boolean(process.env.CI),
	timeout: 30_000,
	reporter: process.env.CI ? [["list"], ["github"]] : "list",
	use: {
		baseURL: `http://localhost:${PORT}`,
		trace: "off",
		screenshot: "only-on-failure",
	},
	projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } }],
	webServer: {
		command: [
			`wrangler d1 migrations apply DB --local --persist-to ${STATE}`,
			`wrangler dev --port ${PORT} --persist-to ${STATE} --var NEWSLETTER_SECRET:local-newsletter-secret-0123456789abcdef`,
		].join(" && "),
		url: `http://localhost:${PORT}/`,
		reuseExistingServer: !process.env.CI,
		timeout: 120_000,
		env: { WRANGLER_SEND_METRICS: "false" },
	},
});

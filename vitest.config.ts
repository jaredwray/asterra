import { defineConfig } from "vitest/config";

// Root test runner. Packages and apps add their own Vitest projects as they are created.
export default defineConfig({
	test: {
		projects: [
			{
				test: {
					name: "contracts",
					include: ["packages/contracts/test/**/*.test.ts"],
					environment: "node",
				},
			},
			{
				test: {
					name: "tools",
					include: ["tools/**/test/**/*.test.ts"],
					environment: "node",
				},
			},
			{
				test: {
					name: "scripts",
					include: ["scripts/test/**/*.test.ts"],
					environment: "node",
				},
			},
			{
				// The pure modules of the web app. Components that need the DOM are in "apps/web" (web-dom, jsdom).
				test: {
					name: "web",
					include: ["apps/web/test/**/*.test.ts"],
					environment: "node",
				},
			},
			{
				// The content build of the website: the link rewrite and the docula output.
				test: {
					name: "website-build",
					include: ["apps/website/test/build/**/*.test.ts"],
					environment: "node",
					testTimeout: 30_000,
				},
			},
			// The shell of the Asterra app, in jsdom (apps/client/vitest.config.ts).
			"apps/client",
			// The components of the web app that need the DOM, in jsdom (apps/web/vitest.config.ts).
			"apps/web",
			// Run inside workerd (apps/dock/vitest.config.ts, apps/website/vitest.config.ts,
			// spikes/email-service/vitest.config.ts).
			"apps/dock",
			"apps/website",
			"spikes/email-service",
		],
	},
});

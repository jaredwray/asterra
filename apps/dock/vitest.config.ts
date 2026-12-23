import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineProject } from "vitest/config";

// The root config runs this project from the repository root, so paths are relative to this file.
const migrations = fileURLToPath(new URL("./migrations", import.meta.url).href);

// Runs inside workerd with the bindings from wrangler.jsonc. test/setup.ts applies the D1 migrations
// from ./migrations to the local DIRECTORY database. Tests save their own mail domains through setup and the API.
export default defineProject(async () => ({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: {
				bindings: {
					TEST_MIGRATIONS: await readD1Migrations(migrations),
					// At least SETUP_TOKEN_MIN_LENGTH (32) characters, or setup stays off.
					SETUP_TOKEN: "test-setup-token-0123456789abcdef",
					// Tests replace `fetch`, so this token never leaves the test.
					AI_GATEWAY_TOKEN: "test-ai-gateway-token",
					// At least 32 characters. The Worker saves no secret without it. A test of a missing key removes it
					// with `withEnv` or with an env of its own.
					ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef",
					// No REALTIME_* secret: test/setup.ts saves the Realtime values in `meet_settings` (Admin › Meet). A
					// MeetingDO uses these bindings, so a test of "not set up" removes the row, not a binding.
				},
			},
		}),
	],
	test: {
		name: "dock",
		include: ["test/**/*.test.ts"],
		setupFiles: ["./test/setup.ts"],
		// These tests run in workerd, with Durable Objects, mail delivery and chat fan-out. Several of them
		// take more than 2 s on an idle runner. The default of 5 s then fails a different test on each busy
		// CI run. A hung test still fails, at this limit.
		testTimeout: 15_000,
	},
}));

import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineProject } from "vitest/config";

// The root config runs this project from the repository root, so paths are relative to this file.
const migrations = fileURLToPath(new URL("./migrations", import.meta.url).href);

// The newsletter, feedback and download handlers run inside workerd with a real local D1 and R2. The config does not read wrangler.jsonc:
// its `main` exists only after the OpenNext build. The tests pass a fake mail binding and a fake fetch.
export default defineProject(async () => ({
	plugins: [
		cloudflareTest({
			miniflare: {
				compatibilityDate: "2026-10-01",
				compatibilityFlags: ["nodejs_compat"],
				d1Databases: ["DB"],
				r2Buckets: ["DOWNLOADS"],
				bindings: { TEST_MIGRATIONS: await readD1Migrations(migrations) },
			},
		}),
	],
	test: {
		name: "website",
		include: ["test/worker/**/*.test.ts"],
		setupFiles: ["./test/worker/setup.ts"],
	},
}));

import { isAppPath } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import { isWorkerPath } from "../src/routes.ts";
import wranglerConfig from "../wrangler.jsonc?raw";

interface WranglerConfig {
	compatibility_date: string;
	compatibility_flags: string[];
	observability: { enabled: boolean };
	assets: { binding: string; not_found_handling: string; run_worker_first: string[] };
	name: string;
	workers_dev?: boolean;
	preview_urls?: boolean;
	[key: string]: unknown;
}

// wrangler.jsonc only uses whole-line comments, so dropping them leaves plain JSON.
const config = JSON.parse(
	wranglerConfig
		.split("\n")
		.filter((line) => !line.trimStart().startsWith("//"))
		.join("\n"),
) as WranglerConfig;

describe("wrangler.jsonc", () => {
	// The Worker gives the status 404 to a path that is not a path of the app, so it must run for each
	// browser navigation. Only the files of the build under `/assets/` need no Worker.
	it("runs the Worker first for each path but /assets/", () => {
		expect(config.assets.run_worker_first).toEqual(["/*", "!/assets/*"]);
		expect(isWorkerPath("/assets/index.js")).toBe(false);
		expect(isAppPath("/assets/index.js")).toBe(false);
	});

	it("serves the shell of the SPA for a path without a static file", () => {
		expect(config.assets.binding).toBe("ASSETS");
		expect(config.assets.not_found_handling).toBe("single-page-application");
	});

	// `runScheduled` does each job of one hourly run. A second cron would run each job twice in its hour.
	it("declares one hourly cron", () => {
		expect((config as { triggers?: { crons?: string[] } }).triggers?.crons).toEqual(["23 * * * *"]);
	});

	it("pins a compatibility date and enables nodejs_compat and observability", () => {
		expect(config.compatibility_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		expect(config.compatibility_flags).toContain("nodejs_compat");
		expect(config.observability.enabled).toBe(true);
	});

	// The CLI makes the config of each instance from this file (tools/cli/test/config.test.ts checks
	// it). An env, a route or an account here would reach each instance, or stop the release build.
	it("names no instance, and keeps the Worker on one origin", () => {
		// A workers.dev host or a Preview URL is a second origin with the same data.
		expect(config.workers_dev).toBe(false);
		expect(config.preview_urls).toBe(false);
		for (const key of ["env", "routes", "route"]) expect(config, key).not.toHaveProperty(key);
		expect(wranglerConfig).not.toMatch(/"account_id"/);
	});
});

describe("isWorkerPath", () => {
	it("matches the prefixes and nothing else", () => {
		expect(isWorkerPath("/healthz")).toBe(true);
		expect(isWorkerPath("/api/v1/system/ping")).toBe(true);
		expect(isWorkerPath("/mcp")).toBe(true);
		expect(isWorkerPath("/.well-known/oauth-protected-resource/mcp")).toBe(true);
		expect(isWorkerPath("/api")).toBe(false);
		expect(isWorkerPath("/mail")).toBe(false);
		expect(isWorkerPath("/")).toBe(false);
	});
});

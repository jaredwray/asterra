import { describe, expect, it } from "vitest";
import { isAppPath, isWorkerPath, WORKER_PATH_PREFIXES } from "../src/app-paths.ts";

// The dock Worker gives the status 404 to each path that is not a path of the web app. A wrong answer here
// gives a page of the app the status 404, or gives the status 200 to a path that no page has.
describe("isAppPath", () => {
	it.each(["/", "", "/mail", "/mail/inbox/thr_1", "/meet/k7qm-2x9d-ptw4-hs6n", "/invite", "//chat", "/%6Dail/inbox"])(
		"is true for %j",
		(path) => {
			expect(isAppPath(path)).toBe(true);
		},
	);

	it.each(["/robots.txt", "/wp-login.php", "/mailbox", "/Mail", "/api", "/x/mail", "/%zz"])(
		"is false for %j",
		(path) => {
			expect(isAppPath(path)).toBe(false);
		},
	);
});

// The dock Worker answers these paths itself, and the service worker of offline mode never answers them. A wrong
// answer gives an API path the shell of the SPA, or lets the service worker keep a credential or a person's content.
describe("isWorkerPath", () => {
	it.each([...WORKER_PATH_PREFIXES, "/api/v1/system/ping", "/.well-known/oauth-protected-resource/mcp"])(
		"is true for %j",
		(path) => {
			expect(isWorkerPath(path)).toBe(true);
		},
	);

	it.each(["/api", "/mail", "/", "/assets/index-abc.js", "/offline-sw.js"])("is false for %j", (path) => {
		expect(isWorkerPath(path)).toBe(false);
	});
});

import { describe, expect, it } from "vitest";
import { isAppPath } from "../src/app-paths.ts";

// The dock Worker gives the status 404 to each path that is not a path of the web app. A wrong answer here
// gives a page of the app the status 404, or gives the status 200 to a path that no page has.
describe("isAppPath", () => {
	it.each([
		"/",
		"",
		"/mail",
		"/mail/inbox/thr_1",
		"/meet/k7qm-2x9d-ptw4-hs6n",
		"/invite",
		"//chat",
		"/%6Dail/inbox",
		"/jobs",
		"/jobs/closed",
	])("is true for %j", (path) => {
		expect(isAppPath(path)).toBe(true);
	});

	it.each(["/robots.txt", "/wp-login.php", "/mailbox", "/Mail", "/api", "/x/mail", "/%zz"])(
		"is false for %j",
		(path) => {
			expect(isAppPath(path)).toBe(false);
		},
	);
});

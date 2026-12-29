import { ApiError } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import { signInErrorMessage } from "../src/features/auth/auth.ts";

describe("the error text of the sign-in page", () => {
	it("shows the text of Asterra for its limit, and a general text for a limit in front of it", () => {
		const detail = "Wait one minute, or use your address and your password.";
		expect(signInErrorMessage(new ApiError(429, { code: "rate_limited", detail }))).toBe(detail);
		expect(signInErrorMessage(new ApiError(429, {}))).toBe("Too many attempts. Wait a moment, then try again.");
	});
});

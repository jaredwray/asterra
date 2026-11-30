import { describe, expect, it } from "vitest";
import { estimate } from "../../src/content/estimate.ts";

// The cost section shows this estimate as a price. The expected values are a calculation by hand from the
// standard user and the Cloudflare list prices, so a unit error in a price or a use (per million against per
// thousand, a month against a year) fails here before it reaches the page.
describe("the cost estimate", () => {
	it.each([
		// 25 users: Workers Paid 5 + Durable Objects requests 0.0375 + time 18.625 + storage 1.50 + R2 storage 3.60.
		[25, 28.76],
		// 100 users: 5 + 0.60 + 89.50 + 9.00 + 14.85 + email 1.8667.
		[100, 120.82],
	])("gives %i standard users $%f a month", (people, monthly) => {
		const result = estimate(people);
		expect(result.monthly).toBeCloseTo(monthly, 2);
		expect(result.yearly).toBeCloseTo(monthly * 12, 1);
	});

	it("charges only Workers Paid when all use stays in the included amounts", () => {
		expect(estimate(1).monthly).toBe(5);
	});
});

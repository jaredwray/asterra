import { SERVICES } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import { homePath, servicesOf } from "../src/lib/services.ts";
import { whoamiOf } from "./offlineFakes.ts";

describe("the services of the organization in the app", () => {
	it("opens the inbox first, then the page of the first service that is on, and Activity when each one is off", () => {
		expect(homePath(SERVICES)).toBe("/mail/inbox");
		expect(homePath(["drive", "chat"])).toBe("/chat");
		expect(homePath(["drive"])).toBe("/drive");
		expect(homePath([])).toBe("/activity");
	});

	it("reads a saved answer of an earlier version, without the list, as each service on", () => {
		const { services: _services, ...earlier } = whoamiOf("prn_1");
		expect(servicesOf(earlier)).toEqual(SERVICES);
		expect(servicesOf({ ...earlier, services: ["chat"] })).toEqual(["chat"]);
	});
});

import type { GeneralAccess } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import { audienceOptions, inheritedAccess } from "../src/features/drive/generalAccess.ts";

const setting = (change: Partial<GeneralAccess>): GeneralAccess => ({
	audience: "organization",
	role: "viewer",
	open_to_agents: false,
	open_to_service_accounts: false,
	item_id: "itm_1",
	inherited: true,
	set_by: null,
	created_at: "2026-01-01T00:00:00.000Z",
	...change,
});

describe("the general access in the share dialog", () => {
	it("offers a public link for a doc and a sheet only, as the server accepts", () => {
		const values = (kind: Parameters<typeof audienceOptions>[0]) => audienceOptions(kind).map(({ value }) => value);
		expect(values("doc")).toEqual(["restricted", "organization", "public"]);
		expect(values("sheet")).toEqual(["restricted", "organization", "public"]);
		expect(values("file")).toEqual(["restricted", "organization"]);
		expect(values("folder")).toEqual(["restricted", "organization"]);
	});

	// An item in a drive that is open to the organization cannot be only for the people with access.
	it("does not say that only people with access can open an item that its drive opens", () => {
		expect(audienceOptions("doc")[0]?.label).toBe("Only people with access");
		expect(audienceOptions("doc", true)[0]).toEqual({ value: "restricted", label: "Same as its drive or folder" });
	});

	it("tells the access that comes from the drive and from the folders, with the highest role", () => {
		expect(inheritedAccess([setting({ inherited: false })], null)).toEqual([]);
		const lines = inheritedAccess([setting({}), setting({ role: "editor", item_id: "itm_2" })], {
			role: "viewer",
			open_to_agents: true,
			open_to_service_accounts: false,
		});
		expect(lines).toHaveLength(2);
		expect(lines[0]).toBe(
			"Everyone in the organization can read each item of this shared drive. Agents also have this access.",
		);
		expect(lines[1]).toBe("Everyone in the organization can read and change it through a folder above.");
	});
});

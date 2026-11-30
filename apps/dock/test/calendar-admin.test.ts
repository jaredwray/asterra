import { env } from "cloudflare:workers";
import { CALENDAR_LIMITS, type InputOf } from "@asterra/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Actor, api, callTool, codeOf, createActor, PASSWORD, seedOrg } from "./helpers.ts";

// Admin › Calendar: an owner or an admin sets the limit of the attendees that one agent or service account adds to the
// calendar of one person. Each caller reads the limit, so an agent knows it. No member, agent or service account
// changes it: an agent must not change its own limit.

let owner: Actor;
let ada: Actor;
let bot: Actor;
let admin: Actor;

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	admin = await createActor(owner, {
		kind: "human",
		display_name: "Alan Admin",
		address: "alan@dock.test",
		org_role: "admin",
		password: PASSWORD,
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

const DEFAULTS = {
	delegate_invites: {
		per_hour: CALENDAR_LIMITS.delegateInvitesPerHourDefault,
		per_day: CALENDAR_LIMITS.delegateInvitesPerDayDefault,
	},
};

const row = () =>
	env.DIRECTORY.prepare("SELECT delegate_invites_per_hour, delegate_invites_per_day FROM calendar_settings").all();

/** The audit lines that the Worker wrote while `run` ran, as text. */
async function auditText(run: () => Promise<unknown>): Promise<string[]> {
	const spy = vi.spyOn(console, "log");
	try {
		await run();
		return spy.mock.calls
			.map((args) => args.map(String).join(" "))
			.filter((line) => line.startsWith("{") && line.includes('"audit":true'));
	} finally {
		spy.mockRestore();
	}
}

describe("the calendar settings of the organization", () => {
	it("let each caller read them, and owners and admins change them, with an audit line", async () => {
		expect(await ada.call("calendar.get_org_settings", {})).toEqual(DEFAULTS);
		const tool = await callTool(bot.key, "calendar_get_org_settings", {});
		expect(tool.isError).toBeUndefined();
		expect(tool.structuredContent).toEqual(DEFAULTS);

		const changed = { delegate_invites: { per_hour: 3, per_day: 5 } };
		const lines = await auditText(async () => {
			expect(await admin.call("calendar.update_org_settings", changed)).toEqual(changed);
		});
		expect(lines).toEqual([expect.stringContaining('"op":"calendar.update_org_settings"')]);
		expect(lines[0]).toContain('"code":"3/5"');
		expect(await ada.call("calendar.get_org_settings", {})).toEqual(changed);
		expect(await owner.call("calendar.update_org_settings", DEFAULTS)).toEqual(DEFAULTS);
		expect((await row()).results).toEqual([{ delegate_invites_per_hour: 60, delegate_invites_per_day: 200 }]);
	});

	it("refuse a member, an agent, a service account and a key without directory.write, and wrong values", async () => {
		const change = { delegate_invites: { per_hour: 1000, per_day: 10_000 } };
		expect(await codeOf(ada.call("calendar.update_org_settings", change))).toBe("forbidden");
		expect(await codeOf(bot.call("calendar.update_org_settings", change))).toBe("forbidden");
		const { principal: service } = await owner.call("directory.create_service_account", {
			display_name: "CI Pipeline",
			address: "ci@dock.test",
			sponsor_id: ada.id,
		});
		const { api_key } = await owner.call("account.create_api_key", { principal_id: service.id, label: "ci" });
		expect(await codeOf(api(api_key.secret)("calendar.update_org_settings", change))).toBe("forbidden");
		const { api_key: calendarOnly } = await admin.call("account.create_api_key", {
			principal_id: admin.id,
			label: "calendar only",
			scopes: ["calendar.read", "calendar.write"],
		});
		expect(await codeOf(api(calendarOnly.secret)("calendar.update_org_settings", change))).toBe("forbidden");

		for (const delegate_invites of [
			{ per_hour: 0, per_day: 5 },
			{ per_hour: 1001, per_day: 2000 },
			{ per_hour: 5, per_day: 10_001 },
			{ per_hour: 2.5, per_day: 5 },
			{ per_hour: 10, per_day: 9 },
		]) {
			expect(await codeOf(owner.call("calendar.update_org_settings", { delegate_invites }))).toBe("invalid");
		}
		const empty = {} as InputOf<"calendar.update_org_settings">;
		expect(await codeOf(owner.call("calendar.update_org_settings", empty))).toBe("invalid");
		expect(await owner.call("calendar.get_org_settings", {})).toEqual(DEFAULTS);
	});
});

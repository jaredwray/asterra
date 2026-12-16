import { env } from "cloudflare:workers";
import type { InputOf } from "@asterra/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type Actor,
	api,
	callTool,
	codeOf,
	createActor,
	PASSWORD,
	seedOrg,
	sessionApi,
	signIn,
} from "./helpers.ts";

// The offline setting of the organization (`apps/client/README.md` › Offline mode). With "app", a person can keep
// a copy of the web app and of some data on a device. Each person reads it; only an owner or an admin changes it,
// with a credential that holds each human scope.

let owner: Actor;
let ada: Actor;
let bot: Actor;

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
});

afterEach(() => {
	vi.restoreAllMocks();
});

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

const stored = () => env.DIRECTORY.prepare("SELECT offline FROM offline_settings").all();

describe("the offline setting of the organization", () => {
	it('is "off" at the start, and owners and admins change it, by REST and by MCP, with an audit line', async () => {
		const admin = await createActor(owner, {
			kind: "human",
			display_name: "Alan Admin",
			address: "alan@dock.test",
			org_role: "admin",
			password: PASSWORD,
		});
		expect(await ada.call("directory.get_offline_settings", {})).toEqual({ offline: "off" });

		const lines = await auditText(async () => {
			expect(await admin.call("directory.update_offline_settings", { offline: "app" })).toEqual({ offline: "app" });
		});
		expect(lines).toEqual([expect.stringContaining('"op":"directory.update_offline_settings"')]);
		expect(lines[0]).toContain('"code":"app"');
		expect(await ada.call("directory.get_offline_settings", {})).toEqual({ offline: "app" });

		const tool = await callTool(owner.key, "directory_update_offline_settings", { offline: "off" });
		expect(tool.isError).toBeUndefined();
		expect(tool.structuredContent).toEqual({ offline: "off" });
		expect((await callTool(ada.key, "directory_get_offline_settings", {})).structuredContent).toEqual({
			offline: "off",
		});
		expect((await stored()).results).toEqual([{ offline: "off" }]);
	});

	it("refuses a member, an agent, a service account and a key without each human scope, and wrong values", async () => {
		const change = { offline: "app" } as const;
		expect(await codeOf(ada.call("directory.update_offline_settings", change))).toBe("forbidden");
		expect(await codeOf(sessionApi(await signIn(ada.address))("directory.update_offline_settings", change))).toBe(
			"forbidden",
		);
		// An agent does not use the Asterra app. It does not read or change the setting.
		expect(await codeOf(bot.call("directory.update_offline_settings", change))).toBe("forbidden");
		expect(await codeOf(bot.call("directory.get_offline_settings", {}))).toBe("forbidden");
		const { principal: service } = await owner.call("directory.create_service_account", {
			display_name: "CI Pipeline",
			address: "ci@dock.test",
			sponsor_id: ada.id,
		});
		const { api_key } = await owner.call("account.create_api_key", { principal_id: service.id, label: "ci" });
		expect(await codeOf(api(api_key.secret)("directory.update_offline_settings", change))).toBe("forbidden");
		// A token of the owner with a part of the scopes: the delegated credential of a person. The setting lets a
		// device keep the data of each person, so `directory.write` is not sufficient. The read needs `directory.read`.
		const { api_key: narrow } = await owner.call("account.create_api_key", {
			principal_id: owner.id,
			label: "directory only",
			scopes: ["directory.read", "directory.write"],
		});
		expect(await codeOf(api(narrow.secret)("directory.update_offline_settings", change))).toBe("forbidden");
		expect(await api(narrow.secret)("directory.get_offline_settings", {})).toEqual({ offline: "off" });

		for (const offline of ["on", "", "APP", null]) {
			const input = { offline } as unknown as InputOf<"directory.update_offline_settings">;
			expect(await codeOf(owner.call("directory.update_offline_settings", input))).toBe("invalid");
		}
		const empty = {} as InputOf<"directory.update_offline_settings">;
		expect(await codeOf(owner.call("directory.update_offline_settings", empty))).toBe("invalid");
		expect((await stored()).results).toEqual([{ offline: "off" }]);
	});
});

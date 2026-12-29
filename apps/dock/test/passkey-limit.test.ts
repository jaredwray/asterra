import { env } from "cloudflare:workers";
import { ApiError, PASSKEY_LIMITS } from "@asterra/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { countPasskeyStart } from "../src/identity/passkey-limit.ts";
import wranglerConfig from "../wrangler.jsonc?raw";
import { type Actor, api, callTool, createActor, ORIGIN, PASSWORD, request, seedOrg } from "./helpers.ts";

const { min, max, default: standard } = PASSKEY_LIMITS.startsPerMinute;

let owner: Actor;
let ada: Actor;
let bot: Actor;

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
});

const setLimit = (passkey_starts_per_minute: number) =>
	owner.call("directory.update_sign_in_settings", { passkey_starts_per_minute });

/** Starts `count` passkey sign-ins from one address, and returns the status of each answer. */
async function start(address: string, count: number): Promise<number[]> {
	const statuses: number[] = [];
	for (let n = 0; n < count; n++) {
		const res = await request("/auth/passkey/options", {
			method: "POST",
			headers: { origin: ORIGIN, "cf-connecting-ip": address },
		});
		statuses.push(res.status);
	}
	return statuses;
}

/** The local count starts again at each minute of the clock, so a test must not run over that time. */
async function awayFromTheMinute(): Promise<void> {
	const left = 60_000 - (Date.now() % 60_000);
	if (left < 15_000) await scheduler.wait(left + 50);
}

async function codeOf(promise: Promise<unknown>): Promise<string | null> {
	const error = await promise.then(
		() => null,
		(e: unknown) => e,
	);
	return error instanceof ApiError ? error.code : null;
}

const repeat = (status: number, count: number) => Array<number>(count).fill(status);

// A test can wait for the next minute first.
describe("the limit of passkey sign-ins", { timeout: 45_000 }, () => {
	it("refuses a start above the number of the admin with 429, and writes no challenge for it", async () => {
		await setLimit(min);
		await awayFromTheMinute();
		expect(await start("192.0.2.10", min + 2)).toEqual([...repeat(200, min), 429, 429]);
		expect(await env.DIRECTORY.prepare("SELECT COUNT(*) AS count FROM passkey_challenges").first("count")).toBe(min);
		// A different network has its own count.
		expect(await start("192.0.2.11", 1)).toEqual([200]);
	});

	it("applies a new number at once, also for a network above the earlier one", async () => {
		await setLimit(min);
		await awayFromTheMinute();
		expect((await start("192.0.2.20", min + 1)).at(-1)).toBe(429);
		await setLimit(min + 2);
		expect(await start("192.0.2.20", min + 3)).toEqual([...repeat(200, min + 2), 429]);
	});

	it("counts the addresses of one IPv6 network together", async () => {
		await setLimit(min);
		await awayFromTheMinute();
		expect(await start("2001:db8:1:2::1", min)).toEqual(repeat(200, min));
		expect(await start("2001:db8:1:2::2", 1)).toEqual([429]);
		expect(await start("2001:db8:1:3::1", 1)).toEqual([200]);
	});

	// The binding has a fixed number of units, and each start takes a part of them. A start succeeds while the count is
	// below the limit of the binding, so the units of one start give the number of starts that succeed.
	it("lets the exact number of the admin through the binding of wrangler.jsonc, for each number", async () => {
		const [binding] = JSON.parse(wranglerConfig.replace(/^\s*\/\/.*$/gm, "")).ratelimits;
		expect(binding).toMatchObject({ name: "PASSKEY_START_LIMIT", simple: { period: 60 } });
		let delta = 0;
		const limiter: RateLimit = {
			limit: async (options) => {
				delta = options.delta ?? 1;
				return { success: true };
			},
		};
		const recorded: Env = { ...env, PASSKEY_START_LIMIT: limiter };
		const wrong: number[] = [];
		for (let limit = min; limit <= max; limit++) {
			await env.DIRECTORY.prepare("UPDATE sign_in_settings SET passkey_starts_per_minute = ?").bind(limit).run();
			await countPasskeyStart(recorded, new Request(`${ORIGIN}/auth/passkey/options`), "req_test");
			if (Math.ceil(binding.simple.limit / delta) !== limit) wrong.push(limit);
		}
		expect(wrong).toEqual([]);
	});

	it("lets a start through when the rate limit does not answer", async () => {
		const limiter = { limit: () => Promise.reject(new Error("The rate limit is not available.")) };
		const broken: Env = { ...env, PASSKEY_START_LIMIT: limiter };
		const start = new Request(`${ORIGIN}/auth/passkey/options`, { method: "POST" });
		await expect(countPasskeyStart(broken, start, "req_test")).resolves.toBeUndefined();
	});
});

describe("the sign-in settings", () => {
	it("have a default, and owners and admins read and change them, by REST and by MCP", async () => {
		const admin = await createActor(owner, {
			kind: "human",
			display_name: "Alan Admin",
			address: "alan@dock.test",
			org_role: "admin",
			password: PASSWORD,
		});
		expect(await admin.call("directory.get_sign_in_settings")).toEqual({ passkey_starts_per_minute: standard });
		const change = { passkey_starts_per_minute: max };
		const spy = vi.spyOn(console, "log");
		expect(await admin.call("directory.update_sign_in_settings", change)).toEqual(change);
		const audits = spy.mock.calls.map(String).filter((line) => line.includes('"audit":true'));
		spy.mockRestore();
		expect(audits).toEqual([expect.stringContaining('"op":"directory.update_sign_in_settings"')]);
		expect(audits[0]).toContain(`"code":"${max}"`);
		expect((await callTool(owner.key, "directory_get_sign_in_settings", {})).structuredContent).toEqual(change);
		const tool = await callTool(owner.key, "directory_update_sign_in_settings", { passkey_starts_per_minute: min });
		expect(tool.structuredContent).toEqual({ passkey_starts_per_minute: min });
		expect(await admin.call("directory.get_sign_in_settings")).toEqual({ passkey_starts_per_minute: min });
	});

	it("refuse a member, an agent and a narrow token, and wrong values", async () => {
		const change = { passkey_starts_per_minute: max };
		for (const actor of [ada, bot]) {
			expect(await codeOf(actor.call("directory.get_sign_in_settings"))).toBe("forbidden");
			expect(await codeOf(actor.call("directory.update_sign_in_settings", change))).toBe("forbidden");
		}
		const { api_key: narrow } = await owner.call("account.create_api_key", {
			label: "directory only",
			scopes: ["directory.read", "directory.write"],
		});
		expect(await codeOf(api(narrow.secret)("directory.update_sign_in_settings", change))).toBe("forbidden");
		for (const value of [min - 1, max + 1, 7.5]) expect(await codeOf(setLimit(value))).toBe("invalid");
		expect(await owner.call("directory.get_sign_in_settings")).toEqual({ passkey_starts_per_minute: standard });
	});
});

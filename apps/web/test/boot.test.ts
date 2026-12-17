import { afterEach, describe, expect, it, vi } from "vitest";
import { loadSession, signOutSession } from "../src/features/auth/boot.ts";
import type { Call } from "../src/offline/saved.ts";
import { ADA, BOB, setup, whoamiOf } from "./offlineFakes.ts";

afterEach(() => vi.unstubAllGlobals());

describe("setup recovery at boot", () => {
	it("shows setup before a stale session can cause an account error", async () => {
		const fetcher = vi.fn(async (url: string) =>
			url === "/auth/setup"
				? Response.json({
						setup_needed: true,
						setup_token: "ready",
						start_fresh_available: true,
					})
				: Response.json({ title: "Internal Server Error" }, { status: 500 }),
		);
		vi.stubGlobal("fetch", fetcher);
		expect(await loadSession()).toMatchObject({ status: "setup", setup: { start_fresh_available: true } });
		expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/auth/setup"]);
	});

	it("opens the new owner's session after setup while the token remains set", async () => {
		const fetcher = vi.fn(async (url: string) =>
			url === "/api/v1/account"
				? Response.json({ principal: { id: "owner" } })
				: Response.json({
						setup_needed: true,
						setup_token: "ready",
						start_fresh_available: true,
					}),
		);
		vi.stubGlobal("fetch", fetcher);
		expect(await loadSession(false)).toMatchObject({ status: "signed-in", whoami: { principal: { id: "owner" } } });
		expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/v1/account"]);
	});

	it("asks for a reload, not a schema dump, when the Worker is a different version", async () => {
		// A Worker from a later deploy can send a setup status that this SPA does not know.
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ setup_needed: true, setup_token: "rotated" })),
		);
		expect(await loadSession()).toEqual({
			status: "error",
			message: "This page and the server are different versions. Reload the page to get the current version.",
		});
	});

	it("shows sign-in when setup is off and the session is absent", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) =>
				url === "/auth/setup"
					? Response.json({ setup_needed: false })
					: Response.json({ code: "unauthenticated" }, { status: 401 }),
			),
		);
		expect(await loadSession()).toEqual({ status: "signed-out", expired: false });
	});
});

describe("the start with offline mode", () => {
	const unreachable = () =>
		vi.fn(async () => {
			throw new TypeError("Failed to fetch");
		});

	async function turnedOn() {
		const offline = setup();
		await offline.mode.turnOn(whoamiOf(ADA));
		return offline;
	}

	it("starts with the saved answer of account.whoami when the server does not answer", async () => {
		const { mode } = await turnedOn();
		vi.stubGlobal("fetch", unreachable());
		expect(await loadSession(true, mode)).toEqual({
			status: "signed-in",
			whoami: whoamiOf(ADA),
			offline: { syncedAt: 1_000_000 },
		});
	});

	it("deletes the saved answer before the sign-in page shows when the session ended", async () => {
		const { mode, records, core } = await turnedOn();
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) =>
				url === "/auth/setup"
					? Response.json({ setup_needed: false })
					: Response.json({ code: "unauthenticated" }, { status: 401 }),
			),
		);
		expect(await loadSession(true, mode)).toEqual({ status: "signed-out", expired: false });
		expect(records.map.size).toBe(0);
		// The choice of the device stays: the same person signs in again and keeps offline mode.
		expect(core.state.state).toBe("on");
		vi.stubGlobal("fetch", unreachable());
		expect(await loadSession(true, mode)).toMatchObject({ status: "error" });
	});

	it("sets off before the page shows when a different person signed in", async () => {
		const { mode, records, core } = await turnedOn();
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) =>
				url === "/auth/setup"
					? Response.json({ setup_needed: false })
					: Response.json(whoamiOf(BOB, "bob@work.example")),
			),
		);
		expect(await loadSession(true, mode)).toMatchObject({ status: "signed-in", whoami: { principal: { id: BOB } } });
		expect(core.state).toEqual({ state: "off" });
		expect(records.map.size).toBe(0);
	});

	it("reads no saved answer in a locked app, and reads it after the unlock", async () => {
		const { mode, core } = await turnedOn();
		vi.stubGlobal("fetch", unreachable());
		core.locked = true;
		expect(await loadSession(true, mode)).toMatchObject({ status: "error" });
		core.locked = false;
		expect(await loadSession(true, mode)).toMatchObject({ status: "signed-in", offline: { syncedAt: 1_000_000 } });
	});

	it("a sign-out removes the saved app, the saved data and the key, also when the server does not answer", async () => {
		const answered = await turnedOn();
		await signOutSession(async () => {}, answered.mode);
		expect(answered.core.state).toEqual({ state: "off" });

		// With no network, the caller gets the failure and the app stays signed in. The device keeps nothing.
		const { mode, records, core, worker, saved } = await turnedOn();
		// A saved answer of a read, as the wrapper of the typed client keeps it.
		const server = { down: false };
		const read = saved.wrap((async () => {
			if (server.down) throw new TypeError("Failed to fetch");
			return { labels: [] };
		}) as unknown as Call) as unknown as (name: string, input?: object) => Promise<unknown>;
		await read("mail.list_labels", {});
		await saved.settled();
		expect(records.meta.size).toBe(1);
		const failure = new TypeError("Failed to fetch");
		await expect(
			signOutSession(async () => {
				throw failure;
			}, mode),
		).rejects.toBe(failure);
		expect(core.state).toEqual({ state: "off" });
		expect(records.map.size).toBe(0);
		expect(records.meta.size).toBe(0);
		expect(worker.remove).toHaveBeenCalled();
		// No record of that person stays readable: a read with no network finds nothing.
		server.down = true;
		await expect(read("mail.list_labels", {})).rejects.toThrow(TypeError);
		expect(records.map.size).toBe(0);
	});
});

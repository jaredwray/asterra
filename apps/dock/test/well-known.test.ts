import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { WELL_KNOWN_ASTERRA_PATH, WellKnownAsterra } from "@asterra/contracts";
import { expect, it } from "vitest";
import worker from "../src/index.ts";
import { bearer, ORIGIN, request } from "./helpers.ts";

// The Asterra app reads this public document before it saves a host (apps/client/README.md › /.well-known/asterra).

it("answers the schema with no authentication, no cookie and a short cache time", async () => {
	for (const headers of [{}, { cookie: "asterra_session=not-a-session" }, bearer("not-a-key")]) {
		const res = await request(WELL_KNOWN_ASTERRA_PATH, { headers });
		expect(res.status).toBe(200);
		expect(res.headers.get("access-control-allow-origin")).toBe("*");
		expect(res.headers.get("cache-control")).toBe("public, max-age=300");
		expect(res.headers.get("set-cookie")).toBeNull();
		const body = WellKnownAsterra.parse(await res.json());
		// Without ASTERRA_HOSTNAME (local development), the host of the request is the host.
		expect(body).toEqual({
			product: "asterra",
			host: new URL(ORIGIN).hostname,
			api: 1,
			capabilities: { native_bridge: 1, offline: 1 },
		});
	}
});

it("names the canonical host, and an alias host answers 308 to the same path on it", async () => {
	const hosts = { ASTERRA_HOSTNAME: "work.example.com", ASTERRA_HOSTNAME_ALIASES: "old.example.com" };
	const fetch = (url: string) =>
		(worker as unknown as Required<Pick<ExportedHandler<Env>, "fetch">>).fetch(
			new Request(url),
			{ ...env, ...hosts } as unknown as Env,
			createExecutionContext(),
		);
	const alias = await fetch(`https://old.example.com${WELL_KNOWN_ASTERRA_PATH}`);
	expect(alias.status).toBe(308);
	expect(alias.headers.get("location")).toBe(`https://work.example.com${WELL_KNOWN_ASTERRA_PATH}`);
	const canonical = await fetch(`https://work.example.com${WELL_KNOWN_ASTERRA_PATH}`);
	expect((await canonical.json()) as unknown).toMatchObject({ host: "work.example.com" });
});

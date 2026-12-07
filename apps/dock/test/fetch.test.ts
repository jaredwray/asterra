import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { events, handlers, watchers } from "../src/handlers.ts";
import worker from "../src/index.ts";

const ORIGIN = "https://dock.test";

describe("GET /healthz", () => {
	it("returns JSON through the Worker entry point for a browser navigation", async () => {
		const res = await get("/healthz", { "sec-fetch-mode": "navigate", accept: "text/html" });
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toMatch(/^application\/json/);
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(res.headers.get("x-request-id")).toBeTruthy();
		expect(await res.json()).toEqual({ ok: true });
	});

	it("works without bindings even when the request has credentials", async () => {
		// The plain vars of the hosts are config, not bindings: the alias check reads them first.
		const unavailable = new Proxy({} as Env, {
			get(_target, key) {
				if (key === "ASTERRA_HOSTNAME" || key === "ASTERRA_HOSTNAME_ALIASES") return undefined;
				throw new Error("Bindings are unavailable");
			},
		});
		const res = await worker.fetch(
			new Request(`${ORIGIN}/healthz`, {
				headers: { cookie: "__Host-soldock_session=old-session", authorization: "Bearer old-key" },
			}),
			unavailable,
			createExecutionContext(),
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
	});
});

function get(path: string, headers?: Record<string, string>): Promise<Response> {
	return exports.default.fetch(new Request(`${ORIGIN}${path}`, headers ? { headers } : {}));
}

// An instance keeps one origin: an alias host (an earlier host) only redirects to the host.
describe("alias hosts", () => {
	const hosts = { ASTERRA_HOSTNAME: "work.asterra.org", ASTERRA_HOSTNAME_ALIASES: "work.soldock.org" };
	const send = (url: string, init: RequestInit<IncomingRequestCfProperties> = {}, vars: Partial<Env> = hosts) =>
		worker.fetch(new Request(url, init), { ...env, ...vars }, createExecutionContext());

	it.each([
		["a navigation to a path of the SPA", "/mail/inbox?q=a%20b", { headers: { "sec-fetch-mode": "navigate" } }],
		["a POST to the API", "/api/v1/system/ping", { method: "POST", body: "{}" }],
		["a request to /healthz", "/healthz", {}],
		// A path that starts with "//" is a network-path reference: the redirect must keep the host.
		["a path that starts with two slashes", "//attacker.example/path?x=1", {}],
	])("redirect %s with 308 to the same path and query on the host", async (_name, path, init) => {
		const res = await send(`https://WORK.soldock.org${path}`, init);
		expect(res.status).toBe(308);
		expect(res.headers.get("location")).toBe(`https://work.asterra.org${path}`);
		expect(res.headers.get("cache-control")).toBe("no-store");
	});

	it("serve the host, and each host when the instance has no alias host", async () => {
		expect((await send("https://work.asterra.org/healthz")).status).toBe(200);
		expect((await send("https://work.soldock.org/healthz", {}, { ASTERRA_HOSTNAME: "work.asterra.org" })).status).toBe(
			200,
		);
	});
});

describe("GET /api/v1/system/ping", () => {
	it("returns { ok: true } with a request id", async () => {
		const res = await get("/api/v1/system/ping");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toMatch(/^application\/json/);
		expect(await res.json()).toEqual({ ok: true });
		expect(res.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
	});

	it("generates a fresh request id per request and ignores a client-supplied one", async () => {
		const a = await get("/api/v1/system/ping", { "x-request-id": "client-chosen-id" });
		const b = await get("/api/v1/system/ping");
		const idA = a.headers.get("x-request-id");
		expect(idA).not.toBe("client-chosen-id");
		expect(idA).not.toBe(b.headers.get("x-request-id"));
	});
});

describe("unknown Worker paths", () => {
	it.each([
		"/api/v1/nope",
		"/api/v2/system/ping",
		"/oauth/nope",
		"/.well-known/nope",
		"/auth/sign-in",
		"/ws/nope",
		"/blob/upload",
		"/dl/token",
		"/hooks/email",
	])("%s returns a problem+json 404, never the SPA", async (path) => {
		const res = await get(path, { "sec-fetch-mode": "navigate", accept: "text/html" });
		expect(res.status).toBe(404);
		expect(res.headers.get("content-type")).toBe("application/problem+json");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("cache-control")).toBe("no-store");
		const requestId = res.headers.get("x-request-id");
		expect(requestId).toBeTruthy();
		expect(await res.json()).toEqual({
			type: "about:blank",
			title: "Not Found",
			status: 404,
			code: "not_found",
			detail: `No route for GET ${path}`,
			instance: path,
			requestId,
		});
	});

	it("returns 404 for a known path with the wrong method", async () => {
		const res = await exports.default.fetch(new Request(`${ORIGIN}/api/v1/system/ping`, { method: "POST" }));
		expect(res.status).toBe(404);
		expect(res.headers.get("content-type")).toBe("application/problem+json");
	});
});

describe("unhandled errors", () => {
	it("return a problem+json 500 that carries the request id and hides the error", async () => {
		const app = createApp(handlers, watchers, events);
		app.get("/api/v1/test/boom", () => {
			throw new Error("secret detail");
		});
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const res = await app.fetch(new Request(`${ORIGIN}/api/v1/test/boom`), env, createExecutionContext());
			expect(res.status).toBe(500);
			expect(res.headers.get("content-type")).toBe("application/problem+json");
			const requestId = res.headers.get("x-request-id");
			expect(requestId).toBeTruthy();
			const text = await res.text();
			expect(text).not.toContain("secret detail");
			expect(JSON.parse(text)).toEqual({
				type: "about:blank",
				title: "Internal Server Error",
				status: 500,
				code: "internal",
				requestId,
			});
			// The detail goes to the log instead, as structured JSON with the same request id.
			const line = JSON.parse(String(logged.mock.calls[0]?.[0]));
			expect(line).toMatchObject({ level: "error", requestId });
			expect(line.err).toContain("secret detail");
		} finally {
			logged.mockRestore();
		}
	});
});

describe("SPA fallback", () => {
	// The Worker runs first for each path but `/assets/*` (config.test.ts checks `run_worker_first`).
	it.each([
		"/",
		"/mail",
		"/mail/inbox/thr_123",
		"/docs/drv_1/itm_abc",
		"/settings",
		"/invite",
		"/meet/k7qm-2x9d-ptw4-hs6n",
	])("%s serves index.html", async (path) => {
		const res = await get(path, { "sec-fetch-mode": "navigate", accept: "text/html" });
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toMatch(/^text\/html/);
		expect(await res.text()).toContain("data-asterra-shell");
	});

	// A site that answers each path with a sign-in page and the status 200 looks like a phishing kit to a scanner.
	// The body stays the shell, so a person sees the "not found" page of the web app.
	it.each(["/wp-login.php", "/some/random/path", "/sitemap.xml", "/api", "/d/itm_abc"])(
		"%s is not a path of the web app, so the shell has the status 404",
		async (path) => {
			for (const headers of [{ "sec-fetch-mode": "navigate", accept: "text/html" }, undefined]) {
				const res = await get(path, headers);
				expect(res.status).toBe(404);
				expect(res.headers.get("content-type")).toMatch(/^text\/html/);
				expect(await res.text()).toContain("data-asterra-shell");
			}
		},
	);

	it("serves a static file outside the paths of the web app with the status 200", async () => {
		const res = await get("/favicon.svg");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toMatch(/^image\/svg\+xml/);
	});
});

describe("GET /robots.txt", () => {
	// An instance is a private workspace: no page of it belongs in a search engine.
	it("tells each crawler to stay out, as plain text", async () => {
		const res = await get("/robots.txt");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
		expect((await res.text()).trim().split(/\r?\n/)).toEqual(["User-agent: *", "Disallow: /"]);
	});
});

describe("GET /.well-known/security.txt", () => {
	it("gives the fields that RFC 9116 needs, with the host of the request", async () => {
		const res = await get("/.well-known/security.txt");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
		const fields = new Map<string, string>();
		for (const line of (await res.text()).split("\n")) {
			const match = /^([A-Za-z-]+): (.+)$/.exec(line);
			if (match) fields.set(match[1] as string, match[2] as string);
		}
		expect(fields.get("Contact")).toMatch(/^https:\/\//);
		expect(fields.get("Canonical")).toBe(`${ORIGIN}/.well-known/security.txt`);
		// RFC 9116 recommends an end date less than one year in the future. A date in the past makes the file stale.
		const expires = Date.parse(fields.get("Expires") ?? "");
		expect(expires).toBeGreaterThan(Date.now() + 24 * 60 * 60 * 1000);
		expect(expires).toBeLessThan(Date.now() + 365 * 24 * 60 * 60 * 1000);
	});
});

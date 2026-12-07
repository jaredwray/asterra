import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type APIRequestContext, expect, test } from "@playwright/test";
import { signIn, unique } from "../support/chat.ts";
import { type Front, startFront } from "../support/front.ts";
import { BASE_URL, SETUP_TOKEN } from "../support/server.ts";
import { DOCK, run, startWorker, WORKER_LOG, type Worker } from "../support/worker.ts";

// The rebuild of a lost instance: a backup of the whole Worker of the run, then `asterra restore --instance` into a
// second, new instance on this machine (its own state, the same ENCRYPTION_KEY, setup not run). The test runs after
// each other test (its own project in playwright.config.ts), so the instance does not change during its backup.

const JSON_HEADERS = { origin: BASE_URL, "content-type": "application/json" };
const CLI = resolve(import.meta.dirname, "../../tools/cli/src/bin.ts");
/** The second instance: its front server and its Worker. */
const NEW_PORT = 8793;
const NEW_WORKER_PORT = 8791;
const NEW_INSPECTOR_PORT = 9233;
const NEW_URL = `http://localhost:${NEW_PORT}`;

/** Runs the asterra CLI. It runs as a child process, so the front servers of this process still answer. */
async function asterra(
	env: Record<string, string>,
	args: string[],
): Promise<{ status: number | null; output: string }> {
	const child = spawn(process.execPath, [CLI, ...args], {
		env: { ...process.env, ASTERRA_BACKUP_PASSPHRASE: "e2e passphrase", ...env },
	});
	let output = "";
	child.stdout.on("data", (chunk: Buffer) => {
		output += chunk.toString();
	});
	child.stderr.on("data", (chunk: Buffer) => {
		output += chunk.toString();
	});
	const status = await new Promise<number | null>((done) => child.once("close", done));
	return { status, output };
}

async function ok<T>(request: APIRequestContext, method: "GET" | "POST", path: string, data?: unknown): Promise<T> {
	const response = await request.fetch(path, { method, headers: JSON_HEADERS, data });
	expect(response.ok(), `${method} ${path}: ${response.status()} ${await response.text()}`).toBe(true);
	return (await response.json()) as T;
}

/** A call to the new instance with a session of it. */
async function newCall<T>(cookie: string, path: string): Promise<{ status: number; body: T }> {
	const response = await fetch(`${NEW_URL}${path}`, { headers: { cookie, origin: NEW_URL } });
	return { status: response.status, body: (await response.json()) as T };
}

test("the CLI rebuilds a lost instance into a new install, and makes it live at the end", async ({ browser }) => {
	test.setTimeout(300_000);
	const owner = await signIn(browser, "nadia");
	const local = `rebuild-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const address = `${local}@example.com`;
	const password = `${local} local password`;
	await ok(owner.request, "POST", "/api/v1/directory/principals", {
		kind: "human",
		display_name: unique("Rebuild"),
		address,
		password,
	});
	const { api_key } = await ok<{ api_key: { secret: string } }>(owner.request, "POST", "/api/v1/account/api-keys", {
		label: "e2e rebuild",
		scopes: ["backups.read"],
	});
	const person = await browser.newContext();
	const session = await person.request.post("/auth/session", { headers: JSON_HEADERS, data: { address, password } });
	expect(session.status(), await session.text()).toBe(200);
	const oldCookie = (await person.cookies()).map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");

	await ok(person.request, "POST", "/api/v1/mail/messages", { to: [address], subject: "Kept mail", text: "Hello" });
	const file = await ok<{ item: { id: string } }>(person.request, "POST", "/api/v1/drive/files", {
		name: "kept.txt",
		mime_type: "text/plain",
		content_base64: Buffer.from("kept file").toString("base64"),
	});
	const doc = await ok<{ item: { id: string } }>(person.request, "POST", "/api/v1/docs", {
		name: "Kept doc",
		markdown: "# Kept doc\n",
	});
	await ok(person.request, "POST", "/api/v1/calendar/events", {
		title: "Kept event",
		when: { kind: "timed", start: "2027-03-01T14:00:00Z", end: "2027-03-01T15:00:00Z", time_zone: "UTC" },
	});
	const { room } = await ok<{ room: { id: string } }>(person.request, "POST", "/api/v1/chat/rooms", {
		kind: "private",
		name: unique("kept"),
	});
	await ok(person.request, "POST", `/api/v1/chat/rooms/${room.id}/messages`, { text: "Kept message" });
	// The mail goes through the outbox of the mailbox. The backup must see it in the inbox.
	await expect
		.poll(async () => JSON.stringify(await ok(person.request, "GET", "/api/v1/mail/threads")), { timeout: 30_000 })
		.toContain("Kept mail");

	const repo = mkdtempSync(join(tmpdir(), "asterra-e2e-rebuild-"));
	const state = mkdtempSync(join(tmpdir(), "asterra-e2e-new-"));
	let front: Front | null = null;
	let worker: Worker | null = null;
	try {
		const backup = await asterra({ ASTERRA_URL: BASE_URL, ASTERRA_TOKEN: api_key.secret }, ["backup", "--repo", repo]);
		expect(backup.status, backup.output).toBe(0);

		// The new instance: the migrations of the same release, the same ENCRYPTION_KEY, and a setup token.
		run(
			"pnpm",
			["exec", "wrangler", "d1", "migrations", "apply", "DIRECTORY", "--local", "--persist-to", state],
			DOCK,
			"y\n",
		);
		front = await startFront(NEW_PORT, NEW_WORKER_PORT, (line) => appendFileSync(WORKER_LOG, line));
		worker = await startWorker(state, SETUP_TOKEN, {
			port: NEW_WORKER_PORT,
			inspectorPort: NEW_INSPECTOR_PORT,
			baseUrl: NEW_URL,
		});
		const setupEnv = { ASTERRA_URL: NEW_URL, ASTERRA_SETUP_TOKEN: SETUP_TOKEN };
		const rebuild = await asterra(setupEnv, ["restore", "--instance", "--repo", repo, "--yes"]);
		expect(rebuild.status, rebuild.output).toBe(0);
		expect(rebuild.output).toContain("The instance is live");

		// The person signs in on the new instance with the same password, and finds each of their things.
		const signedIn = await fetch(`${NEW_URL}/auth/session`, {
			method: "POST",
			headers: { origin: NEW_URL, "content-type": "application/json" },
			body: JSON.stringify({ address, password }),
		});
		expect(signedIn.status, await signedIn.clone().text()).toBe(200);
		const cookie = signedIn.headers
			.getSetCookie()
			.map((value) => value.split(";")[0])
			.join("; ");
		expect(JSON.stringify((await newCall(cookie, "/api/v1/mail/threads")).body)).toContain("Kept mail");
		const content = await newCall<{ content_base64: string }>(cookie, `/api/v1/drive/items/${file.item.id}/content`);
		expect(Buffer.from(content.body.content_base64, "base64").toString()).toBe("kept file");
		expect(JSON.stringify((await newCall(cookie, `/api/v1/docs/${doc.item.id}`)).body)).toContain("Kept doc");
		const events = await newCall(
			cookie,
			"/api/v1/calendar/events?time_min=2027-03-01T00:00:00Z&time_max=2027-03-02T00:00:00Z",
		);
		expect(JSON.stringify(events.body)).toContain("Kept event");
		expect(JSON.stringify((await newCall(cookie, `/api/v1/chat/rooms/${room.id}/messages`)).body)).toContain(
			"Kept message",
		);
		// A session of the old instance does not work on the new one.
		expect((await newCall(oldCookie, "/api/v1/mail/threads")).status).toBe(401);

		const again = await asterra(setupEnv, ["restore", "--instance", "--repo", repo, "--yes"]);
		expect(again.status, again.output).toBe(0);
		expect(again.output).toContain("already rebuilt");
	} finally {
		await worker?.stop();
		await front?.stop();
		rmSync(state, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
		await person.close();
		await owner.close();
	}
});

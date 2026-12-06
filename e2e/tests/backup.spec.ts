import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type APIRequestContext, expect, test } from "@playwright/test";
import { signIn, unique } from "../support/chat.ts";
import { BASE_URL } from "../support/server.ts";

// The backup CLI against the built Worker: a backup of one person, a change, and a restore of their calendar.
// The CLI tests use a fake instance, so this test proves that the CLI and the operations agree.

const JSON_HEADERS = { origin: BASE_URL, "content-type": "application/json" };
const CLI = resolve(import.meta.dirname, "../../tools/cli/src/bin.ts");

/** Runs the asterra CLI with the token of the owner. Returns its exit code and its output. */
function asterra(token: string, args: string[]): { status: number | null; output: string } {
	const result = spawnSync(process.execPath, [CLI, ...args], {
		env: { ...process.env, ASTERRA_URL: BASE_URL, ASTERRA_TOKEN: token, ASTERRA_BACKUP_PASSPHRASE: "e2e passphrase" },
		encoding: "utf8",
		timeout: 120_000,
	});
	return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

async function titles(request: APIRequestContext, headers: Record<string, string>): Promise<string[]> {
	const response = await request.get(
		"/api/v1/calendar/events?time_min=2027-03-01T00:00:00Z&time_max=2027-03-02T00:00:00Z",
		{ headers },
	);
	expect(response.ok(), await response.text()).toBe(true);
	return ((await response.json()) as { events: { title: string }[] }).events.map((event) => event.title).sort();
}

test("the CLI backs up a person, and restores only their calendar", async ({ browser, request }) => {
	test.setTimeout(180_000);
	const owner = await signIn(browser, "nadia");
	const local = `backup-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const address = `${local}@example.com`;
	const password = `${local} local password`;
	const created = await owner.request.post("/api/v1/directory/principals", {
		headers: JSON_HEADERS,
		data: { kind: "human", display_name: unique("Backup"), address, password },
	});
	expect(created.ok(), await created.text()).toBe(true);
	const principalId = ((await created.json()) as { principal: { id: string } }).principal.id;
	const keyResponse = await owner.request.post("/api/v1/account/api-keys", {
		headers: JSON_HEADERS,
		data: { label: "e2e backup", scopes: ["backups.read", "backups.restore"] },
	});
	expect(keyResponse.ok(), await keyResponse.text()).toBe(true);
	const { api_key } = (await keyResponse.json()) as { api_key: { id: string; secret: string } };
	const repo = mkdtempSync(join(tmpdir(), "asterra-e2e-backup-"));

	const person = await browser.newContext();
	const session = await person.request.post("/auth/session", { headers: JSON_HEADERS, data: { address, password } });
	expect(session.status(), await session.text()).toBe(200);
	const event = (title: string) => ({
		title,
		when: { kind: "timed", start: "2027-03-01T14:00:00Z", end: "2027-03-01T15:00:00Z", time_zone: "UTC" },
	});
	try {
		const kept = await person.request.post("/api/v1/calendar/events", { headers: JSON_HEADERS, data: event("Kept") });
		expect(kept.ok(), await kept.text()).toBe(true);

		const backup = asterra(api_key.secret, ["backup", "--repo", repo, "--user", address]);
		expect(backup.status, backup.output).toBe(0);
		expect(asterra(api_key.secret, ["backup", "verify", "--repo", repo]).status).toBe(0);

		const keptId = ((await kept.json()) as { event: { id: string } }).event.id;
		const removed = await person.request.delete(`/api/v1/calendar/events/${keptId}`, { headers: JSON_HEADERS });
		expect(removed.ok(), await removed.text()).toBe(true);
		await person.request.post("/api/v1/calendar/events", { headers: JSON_HEADERS, data: event("Later") });
		expect(await titles(person.request, JSON_HEADERS)).toEqual(["Later"]);

		// The newest snapshot of the repository is the snapshot of the person: `backup --user` wrote it.
		const listed = asterra(api_key.secret, ["backup", "list", "--repo", repo]);
		const snapshot = /\b(\d{8}T\d{6}Z)\b/.exec(listed.output)?.[1];
		expect(snapshot, listed.output).toBeDefined();
		const restore = asterra(api_key.secret, [
			"restore",
			"--repo",
			repo,
			"--user",
			address,
			"--snapshot",
			snapshot as string,
			"--only",
			"calendar",
			"--yes",
		]);
		expect(restore.status, restore.output).toBe(0);
		expect(restore.output).toMatch(/Wrote the safety snapshot/);
		expect(await titles(person.request, JSON_HEADERS)).toEqual(["Kept"]);
	} finally {
		rmSync(repo, { recursive: true, force: true });
		await owner.request.post(`/api/v1/account/api-keys/${api_key.id}/revoke`, { headers: { origin: BASE_URL } });
		await owner.request.delete(`/api/v1/directory/principals/${principalId}`, { headers: { origin: BASE_URL } });
		await person.close();
		await owner.close();
	}
});

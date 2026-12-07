import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	FAKE_APP_ID,
	FAKE_APP_SECRET,
	FAKE_TURN_KEY_ID,
	FAKE_TURN_KEY_TOKEN,
	type FakeSfu,
	startFakeSfu,
} from "./support/fake-sfu.ts";
import { type Front, startFront } from "./support/front.ts";
import { BASE_URL, PORT, SETUP_TOKEN, WORKER_PORT } from "./support/server.ts";
import { DOCK, LIVE_MEET, run, startWorker, WORKER_LOG } from "./support/worker.ts";

const ROOT = resolve(import.meta.dirname, "..");

// The tests and the Worker are on this machine. A proxy of the environment must not get these calls.
process.env.NO_PROXY = [process.env.NO_PROXY, "localhost", "127.0.0.1"].filter(Boolean).join(",");

/** Runs a command to its end, while this process still answers: the front server is in this process. */
async function runWithFront(command: string, args: string[], cwd: string): Promise<void> {
	const child = spawn(command, args, { cwd, env: process.env });
	let output = "";
	child.stdout.on("data", (chunk: Buffer) => {
		output += chunk.toString();
	});
	child.stderr.on("data", (chunk: Buffer) => {
		output += chunk.toString();
	});
	const status = await new Promise<number | null>((done, failed) => {
		child.once("error", failed);
		child.once("close", done);
	});
	if (status !== 0) throw new Error(`${command} ${args.join(" ")} failed:\n${output}`);
}

/**
 * Saves the values of the stand-in SFU in Admin › Meet, as an admin of the seed data, so each Meet test uses the
 * settings path. The live run (MEET_LIVE=1) uses the Worker secrets of `.dev.vars` in place of them.
 */
async function saveMeetSettings(): Promise<void> {
	const session = await fetch(`${BASE_URL}/auth/session`, {
		method: "POST",
		headers: { origin: BASE_URL, "content-type": "application/json" },
		body: JSON.stringify({ address: "tomasz@example.com", password: "tomasz local password" }),
	});
	if (!session.ok) throw new Error(`The sign-in of the admin failed: ${session.status}`);
	const cookie = session.headers
		.getSetCookie()
		.map((value) => value.split(";")[0])
		.join("; ");
	const saved = await fetch(`${BASE_URL}/api/v1/meet/settings`, {
		method: "POST",
		headers: { origin: BASE_URL, cookie, "content-type": "application/json" },
		body: JSON.stringify({
			app_id: FAKE_APP_ID,
			app_secret: FAKE_APP_SECRET,
			turn_key_id: FAKE_TURN_KEY_ID,
			turn_key_token: FAKE_TURN_KEY_TOKEN,
		}),
	});
	if (!saved.ok) throw new Error(`The save of the Meet settings failed: ${saved.status} ${await saved.text()}`);
}

/**
 * Starts the built Worker in `wrangler dev`, with a new local state: the migrations of D1, then the
 * seed data (`tools/seed`). The seed needs the setup token. A Worker with a setup token shows the
 * setup page, so the Worker of the tests starts again without it. Returns the function that stops
 * the Worker and removes the state. The front server (`support/front.ts`) has the address of the tests for the
 * full run, and sends each request to the Worker that runs at that time.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
	if (!existsSync(join(ROOT, "apps/web/dist/index.html"))) {
		throw new Error("The Worker serves the build of the web app. Run `pnpm build` first.");
	}
	const state = mkdtempSync(join(tmpdir(), "asterra-e2e-"));
	mkdirSync(join(WORKER_LOG, ".."), { recursive: true });
	writeFileSync(WORKER_LOG, "");
	let sfu: FakeSfu | null = null;
	let front: Front | null = null;
	const removeState = () => rmSync(state, { recursive: true, force: true });
	try {
		if (!LIVE_MEET) sfu = await startFakeSfu();
		front = await startFront(PORT, WORKER_PORT, (line) => appendFileSync(WORKER_LOG, line));
		// `wrangler d1 migrations apply` asks before it changes the database.
		run(
			"pnpm",
			["exec", "wrangler", "d1", "migrations", "apply", "DIRECTORY", "--local", "--persist-to", state],
			DOCK,
			"y\n",
		);
		const seeding = await startWorker(state, SETUP_TOKEN);
		try {
			await runWithFront("node", ["tools/seed/seed.ts", "--url", BASE_URL, "--setup-token", SETUP_TOKEN], ROOT);
		} finally {
			await seeding.stop();
		}
		const worker = await startWorker(state, null);
		if (!LIVE_MEET) await saveMeetSettings();
		const server = front;
		return async () => {
			const resent = server.resent();
			if (resent > 0) {
				console.log(
					`wrangler dev lost its connection to the Worker for ${resent} request(s). The front server sent each one again (e2e/README.md).`,
				);
			}
			await server.stop();
			await worker.stop();
			await sfu?.stop();
			removeState();
		};
	} catch (error) {
		await front?.stop();
		await sfu?.stop();
		removeState();
		throw error;
	}
}

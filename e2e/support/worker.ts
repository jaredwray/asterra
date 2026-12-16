import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FAKE_SFU_BASE } from "./fake-sfu.ts";
import { ENCRYPTION_KEY, PORT, WORKER_PORT } from "./server.ts";

// The local Worker of the tests: `wrangler dev` on a local state. `global-setup.ts` starts the Worker of the run, and
// the rebuild test starts a second, new instance with its own state.

const ROOT = resolve(import.meta.dirname, "../..");
const DOCK = join(ROOT, "apps/dock");

/**
 * The output of `wrangler dev` of the last run: each request with its status, and each error of the Worker. The
 * `e2e` job of CI uploads the file when a test fails, so the cause of a failed request is in the artifact.
 */
export const WORKER_LOG = join(import.meta.dirname, "../logs/worker.log");

/**
 * The output limit of `wrangler d1 migrations apply`. The command writes the table of all migrations again after each
 * migration, so the output grows with the square of the number of migrations. 62 migrations write more than the
 * 1 MiB default of `spawnSync`.
 */
const MIGRATIONS_OUTPUT_LIMIT = 64 * 1024 * 1024;

/**
 * Applies the D1 migrations of this release to the local state. A failure stops the run, with the output of the
 * command. `wrangler d1 migrations apply` asks before it changes the database, so the input is "y".
 */
export function applyMigrations(state: string): void {
	const result = spawnSync(
		"pnpm",
		["exec", "wrangler", "d1", "migrations", "apply", "DIRECTORY", "--local", "--persist-to", state],
		{ cwd: DOCK, input: "y\n", encoding: "utf8", env: process.env, maxBuffer: MIGRATIONS_OUTPUT_LIMIT },
	);
	if (result.error !== undefined || result.status !== 0) {
		throw new Error(
			`wrangler d1 migrations apply failed (${result.error ?? `status ${result.status}`}):\n${result.stdout}\n${result.stderr}`,
		);
	}
}

async function waitForWorker(worker: ChildProcess, frontPort: number, output: () => string): Promise<void> {
	const end = Date.now() + 120_000;
	while (Date.now() < end) {
		if (worker.exitCode !== null) throw new Error(`wrangler dev stopped:\n${output()}`);
		try {
			// The front server is always on this machine.
			const response = await fetch(`http://localhost:${frontPort}/auth/setup`);
			if (response.ok) return;
		} catch {
			// The Worker does not listen yet.
		}
		await new Promise((done) => setTimeout(done, 500));
	}
	throw new Error(`wrangler dev did not start in 120 seconds:\n${output()}`);
}

export interface Worker {
	stop(): Promise<void>;
}

/**
 * True for the live run (MEET_LIVE=1): the Realtime secrets of a real Cloudflare app are in `apps/dock/.dev.vars`,
 * and the Worker calls Cloudflare Realtime. Each other run uses the stand-in SFU of `support/fake-sfu.ts`.
 */
export const LIVE_MEET = process.env.MEET_LIVE === "1";

/** The Realtime settings of the Worker of a run without credentials: the stand-in SFU on this machine. */
const FAKE_REALTIME_VARS = [`REALTIME_API_BASE:${FAKE_SFU_BASE}`];

/**
 * Starts `wrangler dev` on the state, with the setup token or without it, and waits until it answers through the
 * front server on `frontPort`. A second Worker of the same run (the rebuild test) needs a port and an inspector port
 * of its own.
 */
export async function startWorker(
	state: string,
	setupToken: string | null,
	options: { port?: number; inspectorPort?: number; frontPort?: number } = {},
): Promise<Worker> {
	let log = "";
	const args = ["exec", "wrangler", "dev", "--port", String(options.port ?? WORKER_PORT), "--persist-to", state];
	if (options.inspectorPort !== undefined) args.push("--inspector-port", String(options.inspectorPort));
	args.push("--var", `ENCRYPTION_KEY:${ENCRYPTION_KEY}`);
	if (setupToken !== null) args.push("--var", `SETUP_TOKEN:${setupToken}`);
	if (!LIVE_MEET) for (const value of FAKE_REALTIME_VARS) args.push("--var", value);
	const child = spawn("pnpm", args, {
		cwd: DOCK,
		env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
		// A group of its own, so a stop ends wrangler and workerd together.
		detached: true,
	});
	// The start needs only the first output, for its error. The file gets each line, so the memory does not grow.
	const keep = (chunk: Buffer) => {
		if (log.length < 100_000) log += chunk.toString();
		appendFileSync(WORKER_LOG, chunk);
	};
	child.stdout?.on("data", keep);
	child.stderr?.on("data", keep);
	const stop = async () => {
		if (child.pid === undefined || child.exitCode !== null) return;
		const exited = new Promise((done) => child.once("exit", done));
		try {
			process.kill(-child.pid, "SIGTERM");
		} catch {
			// The group already stopped.
			return;
		}
		await Promise.race([exited, new Promise((done) => setTimeout(done, 10_000))]);
	};
	try {
		await waitForWorker(child, options.frontPort ?? PORT, () => log);
	} catch (error) {
		await stop();
		throw error;
	}
	return { stop };
}

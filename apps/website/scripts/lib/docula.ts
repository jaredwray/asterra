import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The package exports only its ESM library entry (dist/docula.js). The CLI is next to it, in bin/.
const DOCULA_BIN = path.join(path.dirname(fileURLToPath(import.meta.resolve("docula"))), "../bin/docula.js");

/**
 * Runs `docula build` for one staging site into `outDir`. The changelog site logs
 * "No content found for the home page" and still writes its pages, so only the exit code counts.
 */
export async function runDocula(siteDir: string, outDir: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
	await rm(outDir, { recursive: true, force: true });
	await new Promise<void>((resolve, reject) => {
		// docula joins the working folder with --site and --output, also for an absolute path. So pass relative paths.
		const site = path.relative(process.cwd(), siteDir);
		const output = path.relative(process.cwd(), outDir);
		const child = spawn(process.execPath, [DOCULA_BIN, "build", "--site", site, "--output", output], {
			// NO_UPDATE_NOTIFIER: the CLI otherwise asks the npm registry for a newer version.
			env: { ...env, NO_UPDATE_NOTIFIER: "1" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let log = "";
		child.stdout.on("data", (chunk: Buffer) => {
			log += chunk.toString();
		});
		child.stderr.on("data", (chunk: Buffer) => {
			log += chunk.toString();
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (process.env.DEBUG_DOCULA) console.log(log);
			if (code === 0) resolve();
			else reject(new Error(`docula build of ${siteDir} failed with exit code ${code}:\n${log}`));
		});
	});
	// The site gets one robots.txt, from Next (app/robots.ts).
	await rm(path.join(outDir, "robots.txt"), { force: true });
}

// Usage: node tools/cli/scripts/check-release.ts [--bundle <dir>]
// Checks the release bundle with no credentials. For a new instance and for the instance from before
// the CLI, it writes the config of the instance, as `install` and `upgrade` do, and runs
// `wrangler deploy --dry-run` on it. The output must name the resources of the instance. It also checks that the
// license file of the package is a copy of the license of the repository.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { defaultBundleDir, loadBundle } from "../src/bundle.ts";
import { type InstanceTarget, instanceConfig } from "../src/config.ts";

const DOCK = resolve(import.meta.dirname, "../../../apps/dock");
const { values } = parseArgs({ options: { bundle: { type: "string" } } });
const bundle = loadBundle(resolve(values.bundle ?? defaultBundleDir()));

const targets: InstanceTarget[] = [
	{ workerName: "asterra-example", prefix: "asterra-example", hostname: "asterra.example.com" },
	// The development instance keeps the names from before the CLI. Its earlier host is an alias host.
	{ workerName: "soldock-dock-dev", prefix: "soldock", hostname: "work.asterra.org", aliases: ["work.soldock.org"] },
];

let failures = 0;

// npm puts `tools/cli/LICENSE` in the package file. It is a copy of the license of the repository.
const ROOT = resolve(import.meta.dirname, "../../..");
const packageLicense = join(ROOT, "tools/cli/LICENSE");
const license = readFileSync(join(ROOT, "LICENSE"), "utf8");
if (!existsSync(packageLicense) || readFileSync(packageLicense, "utf8") !== license) {
	failures += 1;
	console.error("release check: tools/cli/LICENSE is not a copy of LICENSE. Run `cp LICENSE tools/cli/LICENSE`.");
} else {
	console.log("release check: tools/cli/LICENSE is a copy of LICENSE.");
}
for (const target of targets) {
	const work = mkdtempSync(join(tmpdir(), "asterra-release-check-"));
	try {
		const configPath = join(work, "wrangler.json");
		writeFileSync(configPath, JSON.stringify(instanceConfig(bundle.template, target, bundle.dir)));
		const output = execFileSync(
			"pnpm",
			["exec", "wrangler", "deploy", "--dry-run", "--config", configPath, "--outdir", join(work, "out")],
			{
				cwd: DOCK,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "inherit"],
				env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
			},
		);
		const expected = [
			`env.DIRECTORY (${target.prefix}-directory)`,
			`env.BLOBS (${target.prefix}-blobs)`,
			`env.MAIL_INBOUND (${target.prefix}-mail-inbound)`,
			`env.WEBHOOKS_DLQ (${target.prefix}-webhooks-dlq)`,
			// The instance keeps its host in this var. `upgrade` reads it back.
			`env.ASTERRA_HOSTNAME ("${target.hostname}")`,
			...(target.aliases?.length ? [`env.ASTERRA_HOSTNAME_ALIASES ("${target.aliases.join(",")}")`] : []),
		];
		const missing = expected.filter((line) => !output.includes(line));
		if (!existsSync(join(work, "out", "index.js"))) missing.push("the Worker module index.js");
		if (missing.length > 0) {
			failures += 1;
			console.error(`release check: ${target.workerName}: the dry run does not show ${missing.join("; ")}`);
		} else {
			console.log(`release check: ${target.workerName} (${target.prefix}-*): the dry run passes.`);
		}
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}
if (failures > 0) process.exit(1);

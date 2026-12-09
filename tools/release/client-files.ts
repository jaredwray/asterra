// The files of a release of the Asterra app (src/client-files.ts). The release workflow runs it:
//   node tools/release/client-files.ts copy --os <os> --version <v> --bundle-dir <dir> --out <dir> [--updater]
//   node tools/release/client-files.ts describe --os <os> --out <dir> [--signed]
//   node tools/release/client-files.ts release --version <v> --date <YYYY-MM-DD> --dir <dir>
// `copy` writes the renamed files and plan-<os>.json. The workflow then signs each update file (<name>.sig).
// `describe` writes files-<os>.json. `release` joins the files-*.json of each OS into release.json.

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import type { DownloadFile } from "../../apps/website/src/download/manifest.ts";
import { describeFiles, type PlannedFile, planFiles, type ReleaseOs, releaseEntry } from "./src/client-files.ts";

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: {
		os: { type: "string" },
		version: { type: "string" },
		"bundle-dir": { type: "string" },
		out: { type: "string" },
		dir: { type: "string" },
		date: { type: "string" },
		updater: { type: "boolean", default: false },
		signed: { type: "boolean", default: false },
	},
});

function need(name: keyof typeof values): string {
	const value = values[name];
	if (typeof value !== "string" || value === "") throw new Error(`--${name} is required`);
	return value;
}

function walk(folder: string, root = folder): string[] {
	return readdirSync(folder).flatMap((name) => {
		const path = join(folder, name);
		return statSync(path).isDirectory() ? walk(path, root) : [relative(root, path).split("\\").join("/")];
	});
}

const command = positionals[0];
if (command === "copy") {
	const os = need("os") as ReleaseOs;
	const out = need("out");
	const bundleDir = need("bundle-dir");
	const planned = planFiles(os, need("version"), walk(bundleDir), values.updater);
	mkdirSync(out, { recursive: true });
	for (const file of planned) copyFileSync(join(bundleDir, file.from), join(out, file.to));
	writeFileSync(join(out, `plan-${os}.json`), `${JSON.stringify(planned, null, "\t")}\n`);
	for (const file of planned) console.log(`${file.from} -> ${file.to}${file.update ? " (update)" : ""}`);
} else if (command === "describe") {
	const os = need("os");
	const out = need("out");
	const planned = JSON.parse(readFileSync(join(out, `plan-${os}.json`), "utf8")) as PlannedFile[];
	const files = describeFiles(
		planned,
		(name) => {
			const bytes = readFileSync(join(out, name));
			const sigPath = join(out, `${name}.sig`);
			return {
				size: bytes.length,
				sha256: createHash("sha256").update(bytes).digest("hex"),
				sig: existsSync(sigPath) ? readFileSync(sigPath, "utf8") : null,
			};
		},
		values.signed,
	);
	writeFileSync(join(out, `files-${os}.json`), `${JSON.stringify(files, null, "\t")}\n`);
	console.log(`${files.length} files described for ${os}.`);
} else if (command === "release") {
	const dir = need("dir");
	const files = readdirSync(dir)
		.filter((name) => /^files-(linux|macos|windows)\.json$/.test(name))
		.sort()
		.flatMap((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as DownloadFile[]);
	const release = releaseEntry(need("version"), need("date"), files);
	writeFileSync(join(dir, "release.json"), `${JSON.stringify(release, null, "\t")}\n`);
	console.log(JSON.stringify(release, null, "\t"));
} else {
	console.error("Usage: node tools/release/client-files.ts copy|describe|release [options]");
	process.exit(2);
}

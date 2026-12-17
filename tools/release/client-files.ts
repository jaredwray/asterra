// The files of a build of the Asterra app (src/client-files.ts). The build workflows run it:
//   node tools/release/client-files.ts version [--preview]
//   node tools/release/client-files.ts copy --os <os> --version <v> --bundle-dir <dir> --out <dir> [--updater]
//   node tools/release/client-files.ts describe --os <os> --out <dir> [--signed]
//   node tools/release/client-files.ts release --version <v> --date <YYYY-MM-DD> --dir <dir> [--commit <sha>]
// `version` prints the version of apps/client/src-tauri/Cargo.toml: the version of a release. With --preview it
// prints the version of a preview build of now (<version>-<YYYYMMDDHHMMSS>, UTC). It stops when the version of
// Cargo.toml is a prerelease, is not MAJOR.MINOR.PATCH, or is 0.0.0.
// `copy` writes the renamed files and plan-<os>.json. It packs the macOS app folder as the update archive
// (`.app.tar.gz`). The workflow then signs each update file (<name>.sig).
// `describe` writes files-<os>.json. `release` joins the files-*.json of each OS into release.json.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { DownloadFile } from "../../apps/website/src/download/manifest.ts";
import {
	cargoVersion,
	describeFiles,
	type PlannedFile,
	planFiles,
	previewVersion,
	type ReleaseOs,
	releaseEntry,
	sourceVersion,
} from "./src/client-files.ts";

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: {
		os: { type: "string" },
		version: { type: "string" },
		"bundle-dir": { type: "string" },
		out: { type: "string" },
		dir: { type: "string" },
		date: { type: "string" },
		commit: { type: "string" },
		preview: { type: "boolean", default: false },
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
		// A macOS app holds symbolic links. Do not follow them: list each link as a file.
		return lstatSync(path).isDirectory() ? walk(path, root) : [relative(root, path).split("\\").join("/")];
	});
}

/**
 * Packs a folder as a gzip tar with the folder at the root, as the Tauri bundler does for the macOS update
 * archive. The updater removes the first path segment of each entry, so the root must be the `.app` folder and
 * nothing else. The archive keeps each symbolic link as a link. On macOS, `tar` must not add `._` files or
 * extended attributes: the bundler adds none, and an added file breaks the code signature of the app.
 */
function packFolder(folder: string, archive: string): void {
	const mac = process.platform === "darwin" ? ["--no-xattrs", "--no-mac-metadata"] : [];
	execFileSync("tar", [...mac, "-czf", resolve(archive), "-C", dirname(resolve(folder)), basename(folder)], {
		stdio: "inherit",
		env: { ...process.env, COPYFILE_DISABLE: "1" },
	});
}

const command = positionals[0];
if (command === "version") {
	const cargoToml = new URL("../../apps/client/src-tauri/Cargo.toml", import.meta.url);
	const base = sourceVersion(cargoVersion(readFileSync(cargoToml, "utf8")));
	console.log(values.preview ? previewVersion(base, new Date()) : base);
} else if (command === "copy") {
	const os = need("os") as ReleaseOs;
	const out = need("out");
	const bundleDir = need("bundle-dir");
	const planned = planFiles(os, need("version"), walk(bundleDir), values.updater);
	mkdirSync(out, { recursive: true });
	for (const file of planned) {
		if (file.archive) packFolder(join(bundleDir, file.from), join(out, file.to));
		else copyFileSync(join(bundleDir, file.from), join(out, file.to));
	}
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
				// R2 records the MD5 of an upload. The file route of the website compares it (serve.ts).
				md5: createHash("md5").update(bytes).digest("hex"),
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
	const release = releaseEntry(need("version"), need("date"), files, values.commit || undefined);
	writeFileSync(join(dir, "release.json"), `${JSON.stringify(release, null, "\t")}\n`);
	console.log(JSON.stringify(release, null, "\t"));
} else {
	console.error("Usage: node tools/release/client-files.ts version|copy|describe|release [options]");
	process.exit(2);
}

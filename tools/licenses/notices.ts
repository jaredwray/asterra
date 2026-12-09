// Writes THIRD-PARTY-NOTICES.txt of the Asterra app: node tools/licenses/notices.ts <output file>
// It reads the crates of apps/client/src-tauri (cargo metadata, from Cargo.lock) and the npm packages of the shell
// (pnpm licenses list for @asterra/client and its workspace packages, production only). The release workflow
// runs it before the build, and the app ships the file (tauri.conf.json › bundle.resources).

import { execFileSync, execSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildNotices, type NoticePackage, PREFERENCE, standardTextsFrom } from "./src/notices.ts";

const output = process.argv[2];
if (!output) {
	console.error("Usage: node tools/licenses/notices.ts <output file>");
	process.exit(2);
}

/**
 * The license files of a package folder: LICENSE*, LICENCE*, COPYING* and NOTICE*. Only regular files: a symbolic
 * link can point at any file of the build host, and the notices are public.
 */
function licenseFiles(folder: string): { name: string; text: string }[] {
	return readdirSync(folder)
		.filter((name) => /^(licen[cs]e|copying|notice)/i.test(name) && lstatSync(join(folder, name)).isFile())
		.sort()
		.map((name) => ({ name, text: readFileSync(join(folder, name), "utf8") }));
}

// fileURLToPath gives a native path. On Windows, URL.pathname gives "/D:/...", which Cargo refuses.
const manifest = fileURLToPath(new URL("../../apps/client/src-tauri/Cargo.toml", import.meta.url));
const metadata = JSON.parse(
	execFileSync("cargo", ["metadata", "--locked", "--format-version", "1", "--manifest-path", manifest], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	}),
) as {
	packages: {
		name: string;
		version: string;
		license: string | null;
		authors: string[];
		repository: string | null;
		source: string | null;
		manifest_path: string;
	}[];
};
const packages: NoticePackage[] = metadata.packages
	.filter((crate) => crate.source !== null)
	.map((crate) => ({
		ecosystem: "crate",
		name: crate.name,
		version: crate.version,
		license: crate.license ?? "UNKNOWN",
		authors: crate.authors,
		repository: crate.repository,
		files: licenseFiles(dirname(crate.manifest_path)),
	}));

/**
 * Runs pnpm from PATH and returns its output. On Windows, pnpm can be a `.cmd` file, and Node does not run a
 * `.cmd` file with no shell. So Windows gets one command line for the shell. The arguments are constants of this
 * file, so the shell reads no text from outside.
 */
function pnpm(args: readonly string[]): string {
	const options = { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 } as const;
	if (process.platform === "win32") return execSync(["pnpm", ...args].join(" "), options);
	return execFileSync("pnpm", args, options);
}

const npm = JSON.parse(pnpm(["--filter", "@asterra/client...", "licenses", "list", "--json", "--prod"])) as Record<
	string,
	{ name: string; versions: string[]; paths: string[]; license: string; author?: string; homepage?: string }[]
>;
for (const group of Object.values(npm)) {
	for (const item of group) {
		item.versions.forEach((version, index) => {
			const folder = item.paths[index] ?? item.paths[0];
			if (!folder) return;
			packages.push({
				ecosystem: "npm",
				name: item.name,
				version,
				license: item.license,
				authors: item.author ? [item.author] : [],
				repository: item.homepage ?? null,
				files: licenseFiles(folder),
			});
		});
	}
}

const texts = new URL("./texts/", import.meta.url);
const standard = {
	...standardTextsFrom(packages, PREFERENCE),
	MIT: readFileSync(new URL("MIT.txt", texts), "utf8"),
	"BSD-3-Clause": readFileSync(new URL("BSD-3-Clause.txt", texts), "utf8"),
};
writeFileSync(output, buildNotices(packages, standard, "Third-party notices of the Asterra app"));
console.log(`notices: ${packages.length} packages written to ${output}.`);

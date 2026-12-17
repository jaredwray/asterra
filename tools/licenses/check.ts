import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type CargoMetadata, flattenCargoMetadata } from "./src/cargo.ts";
import { BUILD_FILES, dependenciesOf, type NativeDependency, type NativePolicy, nativeLicenses } from "./src/native.ts";
import { findViolations, flattenPnpmLicenses, type LicensePolicy } from "./src/policy.ts";

const policy = JSON.parse(readFileSync(new URL("./policy.json", import.meta.url), "utf8")) as LicensePolicy;
// `-r` covers every workspace package. From pnpm 11, a plain `licenses list` reads only the root package.
const raw = execFileSync("pnpm", ["-r", "licenses", "list", "--json"], {
	encoding: "utf8",
	maxBuffer: 64 * 1024 * 1024,
});
const packages = flattenPnpmLicenses(raw.trim().length > 0 ? JSON.parse(raw) : {});

// The crates of the Asterra app (apps/client/src-tauri). `--locked` reads Cargo.lock and resolves nothing, so the
// pass never picks a crate that the 7-day cooldown would refuse. CI must run the pass. A machine with no cargo
// skips it with a warning.
const manifest = new URL("../../apps/client/src-tauri/Cargo.toml", import.meta.url);
const lockfile = new URL("../../apps/client/src-tauri/Cargo.lock", import.meta.url);
const ci = process.env.CI === "true";
let crates = 0;
let natives = 0;

/** The Gradle and SwiftPM build files of a crate folder, at most 4 folders deep. */
function buildFiles(folder: string, depth = 0): string[] {
	if (depth > 4) return [];
	return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
		const path = join(folder, entry.name);
		if (entry.isDirectory()) {
			return ["target", "node_modules", ".git"].includes(entry.name) ? [] : buildFiles(path, depth + 1);
		}
		return entry.isFile() && BUILD_FILES.includes(entry.name) ? [path] : [];
	});
}
if (!existsSync(lockfile)) {
	console.error("licenses: apps/client/src-tauri/Cargo.lock is missing. Run cargo generate-lockfile there.");
	process.exit(1);
}
let metadata: CargoMetadata | undefined;
try {
	const output = execFileSync(
		"cargo",
		["metadata", "--locked", "--format-version", "1", "--manifest-path", manifest.pathname],
		{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
	);
	metadata = JSON.parse(output) as CargoMetadata;
} catch (error) {
	if ((error as NodeJS.ErrnoException).code !== "ENOENT" || ci) throw error;
	console.warn(
		"licenses: cargo is not installed, so the crates of apps/client and their Gradle and SwiftPM packages are not checked. CI checks them.",
	);
}
if (metadata) {
	const cargoPackages = flattenCargoMetadata(metadata);
	crates = cargoPackages.length;
	packages.push(...cargoPackages);
	// The Android libraries and the Swift packages of the crates, also of the local plugin (src/native.ts).
	const nativePolicy = JSON.parse(readFileSync(new URL("./native.json", import.meta.url), "utf8")) as NativePolicy;
	const found: NativeDependency[] = [];
	for (const crate of metadata.packages) {
		if (!crate.manifest_path) continue;
		for (const file of buildFiles(dirname(crate.manifest_path))) {
			found.push(...dependenciesOf(basename(file), readFileSync(file, "utf8")));
		}
	}
	const nativePackages = nativeLicenses(found, nativePolicy);
	natives = nativePackages.length;
	packages.push(...nativePackages);
}

const violations = findViolations(packages, policy);
if (violations.length > 0) {
	console.error("Dependency license policy violations (see tools/licenses/policy.json and native.json):");
	for (const v of violations) {
		console.error(`  - ${v.name}@${v.versions.join(",")}: ${v.license}`);
	}
	process.exit(1);
}
console.log(
	`licenses: ${packages.length} packages checked (${crates} crates, ${natives} Gradle and SwiftPM packages), all within policy.`,
);

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { type CargoMetadata, flattenCargoMetadata } from "./src/cargo.ts";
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
if (!existsSync(lockfile)) {
	console.error("licenses: apps/client/src-tauri/Cargo.lock is missing. Run cargo generate-lockfile there.");
	process.exit(1);
}
try {
	const metadata = execFileSync(
		"cargo",
		["metadata", "--locked", "--format-version", "1", "--manifest-path", manifest.pathname],
		{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
	);
	const cargoPackages = flattenCargoMetadata(JSON.parse(metadata) as CargoMetadata);
	crates = cargoPackages.length;
	packages.push(...cargoPackages);
} catch (error) {
	if ((error as NodeJS.ErrnoException).code !== "ENOENT" || ci) throw error;
	console.warn("licenses: cargo is not installed, so the crates of apps/client are not checked. CI checks them.");
}

const violations = findViolations(packages, policy);
if (violations.length > 0) {
	console.error("Dependency license policy violations (see tools/licenses/policy.json):");
	for (const v of violations) {
		console.error(`  - ${v.name}@${v.versions.join(",")}: ${v.license}`);
	}
	process.exit(1);
}
console.log(`licenses: ${packages.length} packages checked (${crates} crates), all within policy.`);

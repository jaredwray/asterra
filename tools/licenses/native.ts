// Checks the dependencies of Gradle and SwiftPM build files against native.json and policy.json:
//   node tools/licenses/native.ts <build file>...
// `pnpm licenses:check` reads the build files of each crate of the Asterra app. This entry is for the build files
// that exist only in CI: `tauri android init` writes the Android project (gen/android) from a template of the
// Tauri CLI, and the repository does not keep it. The Android job of client.yaml runs this file after that step.
// A file that does not exist is an error, so a new layout of the template does not pass with no check.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { dependenciesOf, type NativePolicy, nativeLicenses } from "./src/native.ts";
import { findViolations, type LicensePolicy } from "./src/policy.ts";

const files = process.argv.slice(2);
if (files.length === 0) {
	console.error("Usage: node tools/licenses/native.ts <build file>...");
	process.exit(2);
}
const policy = JSON.parse(readFileSync(new URL("./policy.json", import.meta.url), "utf8")) as LicensePolicy;
const native = JSON.parse(readFileSync(new URL("./native.json", import.meta.url), "utf8")) as NativePolicy;
const packages = nativeLicenses(
	files.flatMap((file) => dependenciesOf(basename(file), readFileSync(file, "utf8"))),
	native,
);
const violations = findViolations(packages, policy);
if (violations.length > 0) {
	console.error("Gradle and SwiftPM packages with no reviewed license (see tools/licenses/native.json):");
	for (const violation of violations) {
		console.error(`  - ${violation.name}@${violation.versions.join(",")}: ${violation.license}`);
	}
	process.exit(1);
}
console.log(`licenses: ${packages.length} Gradle and SwiftPM packages of ${files.length} files, all within policy.`);

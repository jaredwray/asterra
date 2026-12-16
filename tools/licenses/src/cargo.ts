import type { LicensedPackage } from "./policy.ts";

/** The fields of `cargo metadata --format-version 1` that the license pass reads. */
export interface CargoMetadata {
	packages: Array<{
		name: string;
		version: string;
		license: string | null;
		source: string | null;
		/** The path of the `Cargo.toml` of the crate. The native pass reads the build files next to it. */
		manifest_path?: string;
	}>;
}

/**
 * Lists the third-party crates of a Cargo workspace. A crate of the workspace itself has no `source` and is not
 * listed. Each name has the prefix `cargo:`, so an exception in policy.json never matches an npm package of the
 * same name. A crate with no SPDX expression (only `license-file`) gets `UNKNOWN`, which the policy refuses.
 * The old form `MIT/Apache-2.0` means `MIT OR Apache-2.0`.
 */
export function flattenCargoMetadata(metadata: CargoMetadata): LicensedPackage[] {
	const byName = new Map<string, LicensedPackage>();
	for (const crate of metadata.packages) {
		if (crate.source === null) continue;
		const license = crate.license?.trim() ? crate.license.split("/").join(" OR ") : "UNKNOWN";
		const key = `cargo:${crate.name}\u0000${license}`;
		const entry = byName.get(key);
		if (entry) entry.versions.push(crate.version);
		else byName.set(key, { name: `cargo:${crate.name}`, versions: [crate.version], license });
	}
	return [...byName.values()];
}

import { describe, expect, it } from "vitest";
import { flattenCargoMetadata } from "../src/cargo.ts";
import { findViolations } from "../src/policy.ts";

const REGISTRY = "registry+https://github.com/rust-lang/crates.io-index";

describe("the cargo license pass", () => {
	// A crate of the workspace is our own code. A crate with only a license file has no SPDX expression to check,
	// so the policy must refuse it, not pass it.
	it("skips workspace crates, reads the old slash form, and refuses a crate with no SPDX expression", () => {
		const packages = flattenCargoMetadata({
			packages: [
				{ name: "asterra-client", version: "0.1.0", license: "MIT", source: null },
				{ name: "serde", version: "1.0.228", license: "MIT OR Apache-2.0", source: REGISTRY },
				{ name: "old", version: "0.1.0", license: "MIT/Apache-2.0", source: REGISTRY },
				{ name: "ring", version: "0.17.14", license: null, source: REGISTRY },
				{ name: "serde", version: "1.0.200", license: "MIT OR Apache-2.0", source: REGISTRY },
			],
		});
		expect(packages).toEqual([
			{ name: "cargo:serde", versions: ["1.0.228", "1.0.200"], license: "MIT OR Apache-2.0" },
			{ name: "cargo:old", versions: ["0.1.0"], license: "MIT OR Apache-2.0" },
			{ name: "cargo:ring", versions: ["0.17.14"], license: "UNKNOWN" },
		]);
		expect(findViolations(packages, { allowed: ["MIT"], exceptions: [] }).map((v) => v.name)).toEqual(["cargo:ring"]);
	});

	// An npm exception must not excuse a crate of the same name, and the other way.
	it("keeps the exceptions of crates apart from the exceptions of npm packages", () => {
		const packages = flattenCargoMetadata({
			packages: [{ name: "semver", version: "1.0.0", license: "GPL-3.0-only", source: REGISTRY }],
		});
		const npmException = { name: "semver", license: "GPL-3.0-only", reason: "an npm package" };
		expect(findViolations(packages, { allowed: [], exceptions: [npmException] })).toHaveLength(1);
		const cargoException = { ...npmException, name: "cargo:semver" };
		expect(findViolations(packages, { allowed: [], exceptions: [cargoException] })).toHaveLength(0);
	});
});

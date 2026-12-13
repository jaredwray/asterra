// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The version of the app has one source: [package].version in src-tauri/Cargo.toml. Tauri reads it when
// tauri.conf.json has no version. The release workflow reads it for the tag `client-v<version>`, and the update
// check sends it. package.json must agree, so a person who reads it does not see a different version.

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

function cargoVersion(text: string): string {
	const section = text.split(/^\[/m).find((part) => part.startsWith("package]"));
	const match = section?.match(/^version\s*=\s*"([^"]+)"/m);
	if (!match?.[1]) throw new Error("Cargo.toml has no [package].version");
	return match[1];
}

describe("the version of the app", () => {
	it("is the same in Cargo.toml and package.json, and tauri.conf.json has none", () => {
		const version = cargoVersion(read("../../src-tauri/Cargo.toml"));
		expect(version).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);
		expect(JSON.parse(read("../../package.json")).version).toBe(version);
		expect(JSON.parse(read("../../src-tauri/tauri.conf.json"))).not.toHaveProperty("version");
	});
});

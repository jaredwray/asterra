import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { CRATES_IO, findYoungCrates, indexPath, MIN_AGE_MS, parseCargoLock, publishTime } from "../src/cargo-age.ts";

const NOW = Date.parse("2026-12-07T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();

const LOCK = `version = 4

[[package]]
name = "asterra-client"
version = "0.1.0"
dependencies = [
 "tokio",
]

[[package]]
name = "tokio"
version = "1.54.1"
source = "${CRATES_IO}"
checksum = "abc"

[[package]]
name = "fresh"
version = "1.0.0"
source = "${CRATES_IO}"

[[package]]
name = "from-git"
version = "0.1.0"
source = "git+https://example.com/repo#abc"

[metadata]
name = "not-a-package"
`;

it("reads the packages of a Cargo.lock and keeps their sources", () => {
	expect(parseCargoLock(LOCK)).toEqual([
		{ name: "asterra-client", version: "0.1.0", source: null },
		{ name: "tokio", version: "1.54.1", source: CRATES_IO },
		{ name: "fresh", version: "1.0.0", source: CRATES_IO },
		{ name: "from-git", version: "0.1.0", source: "git+https://example.com/repo#abc" },
	]);
});

it("refuses a crate from crates.io that is younger than 7 days, or that has no publish time", () => {
	const crates = parseCargoLock(LOCK);
	const published = new Map<string, string | null>([
		["tokio@1.54.1", iso(NOW - MIN_AGE_MS)],
		["fresh@1.0.0", iso(NOW - 6 * DAY)],
	]);
	expect(findYoungCrates(crates, published, NOW, [])).toEqual([
		{ name: "fresh", version: "1.0.0", published: iso(NOW - 6 * DAY) },
	]);
	published.delete("tokio@1.54.1");
	expect(findYoungCrates(crates, published, NOW, []).map((v) => v.name)).toEqual(["tokio", "fresh"]);
});

it("lets an exception pass only for its exact version", () => {
	const crates = parseCargoLock(LOCK);
	const published = new Map<string, string | null>([
		["tokio@1.54.1", iso(NOW - 30 * DAY)],
		["fresh@1.0.0", iso(NOW - DAY)],
	]);
	const reason = "approved";
	expect(findYoungCrates(crates, published, NOW, [{ crate: "fresh", version: "1.0.0", reason }])).toEqual([]);
	expect(findYoungCrates(crates, published, NOW, [{ crate: "fresh", version: "1.0.1", reason }])).toHaveLength(1);
});

it("finds the index path and the publish time of a version", () => {
	expect(["a", "ab", "abc", "pin-project-lite", "Serde"].map(indexPath)).toEqual([
		"1/a",
		"2/ab",
		"3/a/abc",
		"pi/n-/pin-project-lite",
		"se/rd/serde",
	]);
	const file = `${JSON.stringify({ vers: "0.2.18", pubtime: "2026-11-19T16:48:32Z" })}\n${JSON.stringify({ vers: "0.2.19", pubtime: "2026-12-02T16:29:14Z" })}\n`;
	expect(publishTime(file, "0.2.19")).toBe("2026-12-02T16:29:14Z");
	expect(publishTime(file, "0.3.0")).toBeNull();
});

// Each exception must name a version that Cargo.lock holds, so a stale entry does not stay in the file.
it("has an exception only for a version in Cargo.lock", () => {
	const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
	const locked = new Set(
		parseCargoLock(read("apps/client/src-tauri/Cargo.lock")).map((crate) => `${crate.name}@${crate.version}`),
	);
	const { exceptions } = JSON.parse(read("tools/licenses/cargo-cooldown.json")) as {
		exceptions: Array<{ crate: string; version: string; reason: string }>;
	};
	for (const exception of exceptions) {
		expect(locked, `${exception.crate}@${exception.version}`).toContain(`${exception.crate}@${exception.version}`);
		expect(exception.reason.length).toBeGreaterThan(20);
	}
});

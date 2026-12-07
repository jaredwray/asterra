import { readFileSync } from "node:fs";
import {
	type AgeException,
	CRATES_IO,
	findYoungCrates,
	indexPath,
	parseCargoLock,
	publishTime,
} from "./src/cargo-age.ts";

// The age check of apps/client/src-tauri/Cargo.lock (src/cargo-age.ts). It reads the publish times from the
// sparse index of crates.io, so it needs the network. It needs no cargo, so CI runs it before cargo builds a crate.

const lockfile = new URL("../../apps/client/src-tauri/Cargo.lock", import.meta.url);
const { exceptions } = JSON.parse(readFileSync(new URL("./cargo-cooldown.json", import.meta.url), "utf8")) as {
	exceptions: AgeException[];
};
const crates = parseCargoLock(readFileSync(lockfile, "utf8"));
const names = [...new Set(crates.filter((crate) => crate.source === CRATES_IO).map((crate) => crate.name))];

const files = new Map<string, string>();
const queue = [...names];
async function worker() {
	for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
		const response = await fetch(`https://index.crates.io/${indexPath(name)}`, {
			headers: { "user-agent": "asterra-cargo-age-check" },
		});
		if (!response.ok) throw new Error(`cargo-age: the index has no file for ${name} (HTTP ${response.status}).`);
		files.set(name, await response.text());
	}
}
await Promise.all(Array.from({ length: 16 }, worker));

const published = new Map<string, string | null>();
for (const crate of crates) {
	const file = files.get(crate.name);
	if (file !== undefined) published.set(`${crate.name}@${crate.version}`, publishTime(file, crate.version));
}
const violations = findYoungCrates(crates, published, Date.now(), exceptions);
if (violations.length > 0) {
	console.error("cargo-age: these crates in Cargo.lock are younger than the 7-day cooldown:");
	for (const v of violations)
		console.error(`  - ${v.name}@${v.version}: published ${v.published ?? "at an unknown time"}`);
	console.error(
		"Wait until they are 7 days old. Only the maintainer adds an exception (tools/licenses/cargo-cooldown.json).",
	);
	process.exit(1);
}
console.log(
	`cargo-age: ${names.length} crates from crates.io checked, each 7 days old or older (${exceptions.length} exception).`,
);

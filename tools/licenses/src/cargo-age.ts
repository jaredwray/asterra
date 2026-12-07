/**
 * The age check of the crates in Cargo.lock. `.cargo/config.toml` keeps a 7-day cooldown, but cargo applies it
 * only when it selects a new version. With `--locked`, cargo accepts each version that Cargo.lock holds. So a
 * change to Cargo.lock could add a crate that is younger than 7 days. This check refuses such a crate, except a
 * version that `cargo-cooldown.json` names. CI runs it before cargo builds a crate.
 */

/** The cooldown of `.cargo/config.toml` (`global-min-publish-age = "7 days"`). test/cooldown.test.ts keeps both. */
export const MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** The source of a crate from crates.io in Cargo.lock. Only these crates have a publish time in the index. */
export const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";

export interface LockedCrate {
	name: string;
	version: string;
	source: string | null;
}

/** A version that the maintainer let into Cargo.lock before the end of its cooldown. */
export interface AgeException {
	crate: string;
	version: string;
	reason: string;
}

export interface AgeViolation {
	name: string;
	version: string;
	/** The publish time from the index, or null when the index has no such version or no time for it. */
	published: string | null;
}

/**
 * Reads the `[[package]]` entries of a Cargo.lock. The file is TOML that cargo writes, with one `key = "value"`
 * on each line. The check needs only `name`, `version` and `source`.
 */
export function parseCargoLock(text: string): LockedCrate[] {
	const crates: LockedCrate[] = [];
	let current: Partial<LockedCrate> | null = null;
	const flush = () => {
		if (current?.name && current.version) {
			crates.push({ name: current.name, version: current.version, source: current.source ?? null });
		}
	};
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.startsWith("[")) {
			flush();
			current = trimmed === "[[package]]" ? {} : null;
			continue;
		}
		const match = /^(name|version|source) = "([^"]*)"$/.exec(trimmed);
		const [, key, value] = match ?? [];
		if (current && key && value !== undefined) current[key as "name" | "version" | "source"] = value;
	}
	flush();
	return crates;
}

/** The path of a crate in the sparse index of crates.io, for example `pi/n-/pin-project-lite`. */
export function indexPath(name: string): string {
	const lower = name.toLowerCase();
	if (lower.length <= 2) return `${lower.length}/${lower}`;
	if (lower.length === 3) return `3/${lower[0]}/${lower}`;
	return `${lower.slice(0, 2)}/${lower.slice(2, 4)}/${lower}`;
}

/** The publish time of one version in the index file of a crate (one JSON object on each line). */
export function publishTime(indexFile: string, version: string): string | null {
	for (const line of indexFile.split("\n")) {
		if (!line.trim()) continue;
		const entry = JSON.parse(line) as { vers?: string; pubtime?: string };
		if (entry.vers === version) return entry.pubtime ?? null;
	}
	return null;
}

/**
 * Finds each crate from crates.io that is younger than the cooldown at `now`. A crate with no publish time fails
 * too: the check cannot prove its age. A crate that `exceptions` names with the same version passes.
 */
export function findYoungCrates(
	crates: LockedCrate[],
	published: Map<string, string | null>,
	now: number,
	exceptions: AgeException[],
): AgeViolation[] {
	const excepted = new Set(exceptions.map((exception) => `${exception.crate}@${exception.version}`));
	const violations: AgeViolation[] = [];
	for (const crate of crates) {
		if (crate.source !== CRATES_IO) continue;
		const key = `${crate.name}@${crate.version}`;
		if (excepted.has(key)) continue;
		const time = published.get(key) ?? null;
		const at = time === null ? Number.NaN : Date.parse(time);
		if (Number.isNaN(at) || now - at < MIN_AGE_MS) {
			violations.push({ name: crate.name, version: crate.version, published: time });
		}
	}
	return violations;
}

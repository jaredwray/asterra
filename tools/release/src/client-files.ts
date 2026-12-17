// The files of a build of the Asterra app. The build workflow builds each OS, then this module gives each
// bundle its public name (`Asterra_<version>_<os>_<arch>.<ext>`), and writes the entries of
// apps/website/content/downloads.json. The name holds the version, and the update signature covers the name,
// so the app can check that a signed file is the offered version (crates/core/src/update.rs).
//
// The Tauri build makes no update file: the update key is not in the build. On Linux and Windows the installer is
// also the update file. On macOS the release packs the built `.app` folder as `.app.tar.gz`, the same archive
// that the Tauri bundler makes: a gzip tar with the `.app` folder at the root.

import type { DownloadFile, Release } from "../../../apps/website/src/download/manifest.ts";
import { COMMITS_URL, parseManifest, parseVersion, RELEASES_URL } from "../../../apps/website/src/download/manifest.ts";

export type ReleaseOs = "linux" | "macos" | "windows";

/** A bundle of the Tauri build, and its public name. */
export type PlannedFile = Pick<DownloadFile, "os" | "arch" | "bundle" | "installer"> & {
	/** The path in the bundle folder, for example `deb/Asterra_0.1.0_amd64.deb`. */
	from: string;
	to: string;
	/** True when `from` is a folder (`macos/Asterra.app`) that the release packs as a gzip tar. */
	archive: boolean;
	/** True when the release signs it for the updater. */
	update: boolean;
};

type Rule = Pick<PlannedFile, "arch" | "bundle" | "installer"> & {
	folder: string;
	suffix: string;
	ext: string;
	update: "updater" | "never" | "only";
};

/** The bundles of each OS. The runners build Linux and Windows for x86-64, and macOS as one universal app. */
const RULES: Record<ReleaseOs, Rule[]> = {
	linux: [
		{ folder: "deb", suffix: ".deb", ext: ".deb", arch: "x86_64", bundle: "deb", installer: true, update: "updater" },
		{ folder: "rpm", suffix: ".rpm", ext: ".rpm", arch: "x86_64", bundle: "rpm", installer: true, update: "updater" },
	],
	macos: [
		{ folder: "dmg", suffix: ".dmg", ext: ".dmg", arch: "universal", bundle: "dmg", installer: true, update: "never" },
		{
			folder: "macos",
			suffix: ".app",
			ext: ".app.tar.gz",
			arch: "universal",
			bundle: "app",
			installer: false,
			update: "only",
		},
	],
	windows: [
		{
			folder: "nsis",
			suffix: "-setup.exe",
			ext: ".exe",
			arch: "x86_64",
			bundle: "nsis",
			installer: true,
			update: "updater",
		},
	],
};

/**
 * Gives each bundle its public name. `listing` holds the paths in the bundle folder. It throws when a bundle is
 * missing or is there two times, so the release never publishes a stale file of an earlier build. The macOS
 * app is a folder with no version in its name: the plan finds it from the files in it. The other bundles are
 * files, and must have the version in their names.
 */
export function planFiles(os: ReleaseOs, version: string, listing: readonly string[], updater: boolean): PlannedFile[] {
	const planned: PlannedFile[] = [];
	for (const rule of RULES[os]) {
		if (rule.update === "only" && !updater) continue;
		const archive = rule.bundle === "app";
		const found = new Set<string>();
		for (const path of listing) {
			const [folder, name, ...rest] = path.split("/");
			if (folder !== rule.folder || !name || !name.endsWith(rule.suffix)) continue;
			// The app is a folder, so the listing holds its files. Each other bundle is one file.
			if (archive ? rest.length === 0 : rest.length > 0) continue;
			// rpm writes a prerelease as 1.0.0~beta.1.
			if (archive || name.includes(version) || name.includes(version.replace("-", "~"))) {
				found.add(`${folder}/${name}`);
			}
		}
		const matches = [...found];
		if (matches.length !== 1) {
			throw new Error(`${os}: expected one ${rule.folder}/*${rule.suffix} of ${version}, found ${matches.length}`);
		}
		planned.push({
			from: matches[0] as string,
			to: `Asterra_${version}_${os}_${rule.arch}${rule.ext}`,
			archive,
			os,
			arch: rule.arch,
			bundle: rule.bundle,
			installer: rule.installer,
			update: rule.update === "only" || (rule.update === "updater" && updater),
		});
	}
	return planned;
}

/** The facts of a renamed file: its size, its SHA-256, its MD5 and, for an update file, the text of its `.sig`. */
export type FileFacts = { size: number; sha256: string; md5: string; sig: string | null };

/** The manifest entries of the planned files. `signed` is true when the OS signing (Apple) was in the build. */
export function describeFiles(
	planned: readonly PlannedFile[],
	facts: (name: string) => FileFacts,
	signed: boolean,
): DownloadFile[] {
	return planned.map((file) => {
		const { size, sha256, md5, sig } = facts(file.to);
		if (file.update && !sig) throw new Error(`${file.to}: an update file needs its .sig`);
		const entry: DownloadFile = {
			os: file.os,
			arch: file.arch,
			bundle: file.bundle,
			installer: file.installer,
			name: file.to,
			size,
			sha256,
			md5,
			signed: signed && file.os === "macos",
		};
		if (file.update && sig) entry.sig = sig.trim();
		return entry;
	});
}

/**
 * The version of the source, when a build can have it: `MAJOR.MINOR.PATCH` with no prerelease part, and not
 * `0.0.0`. It is the version of a release. A preview build adds the time of the build to it.
 */
export function sourceVersion(base: string): string {
	const parsed = parseVersion(base);
	if (!parsed || parsed.pre.length > 0 || base === "0.0.0") {
		throw new Error(`The version "${base}" cannot have a build: it must be MAJOR.MINOR.PATCH, not 0.0.0`);
	}
	return base;
}

/**
 * The version of a preview build: the version of the source, then the UTC time of the build as
 * `YYYYMMDDHHMMSS`. For example `0.2.0-20261216051303`. It is a prerelease of the source version, so each
 * preview build is lower than the release of that version, and a later build is higher than an earlier build.
 */
export function previewVersion(base: string, now: Date): string {
	return `${sourceVersion(base)}-${now.toISOString().slice(0, 19).replace(/[-:T]/g, "")}`;
}

/** The `version` line of the `[package]` section of a Cargo.toml: the one source of the version of the app. */
export function cargoVersion(cargoToml: string): string {
	let inPackage = false;
	for (const line of cargoToml.split(/\r?\n/)) {
		if (line.startsWith("[")) inPackage = line.trim() === "[package]";
		const match = inPackage ? /^version\s*=\s*"([^"]*)"/.exec(line) : null;
		if (match) return match[1] as string;
	}
	throw new Error("Cargo.toml has no version in [package]");
}

/**
 * The release entry for downloads.json. A version with a prerelease part goes to the preview channel. The
 * rollout starts at 0: the promote PR sets it, so a merge alone offers the update to nobody. With `commit`, the
 * notes are the commits of the build: a preview build has no GitHub Release.
 */
export function releaseEntry(version: string, date: string, files: DownloadFile[], commit?: string): Release {
	const release: Release = {
		version,
		channel: version.includes("-") ? "preview" : "stable",
		date,
		rollout: 0,
		notes: commit ? `${COMMITS_URL}${commit}` : `${RELEASES_URL}client-v${version}`,
		files,
	};
	// The same rules as the website: a bad entry stops the release before any upload.
	parseManifest({ releases: [release] });
	return release;
}

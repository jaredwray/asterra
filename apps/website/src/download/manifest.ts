// The download manifest: content/downloads.json. It lists each release of the Asterra app that the site offers.
// A promote is a reviewed PR that adds a release to the file. A rollback is a revert of that PR, or a `rollback`
// reason on the release. The page, the file route and the update route read the same file, and this module
// refuses a file that does not obey the rules below. So a bad manifest stops the build and the tests.

export type Os = "macos" | "windows" | "linux";
export type Arch = "x86_64" | "aarch64" | "universal";
/** The Tauri bundle type. `app` is the macOS update archive (`.app.tar.gz`). */
export type Bundle = "dmg" | "app" | "nsis" | "deb" | "rpm";
export type Channel = "stable" | "preview";

export type DownloadFile = {
	os: Os;
	arch: Arch;
	bundle: Bundle;
	/** True for a file that the download page offers. */
	installer: boolean;
	name: string;
	size: number;
	sha256: string;
	/** The MD5 of the file, 32 lowercase hex digits. R2 records it at upload, and the file route compares it. */
	md5: string;
	signed: boolean;
	/**
	 * The minisign signature for the updater: the text of the `.sig` file. A file with a sig is an update file. On
	 * Linux and Windows the installer is also the update file; on macOS the update file is the `.app.tar.gz`.
	 */
	sig?: string;
};

export type Release = {
	version: string;
	channel: Channel;
	/** The release day, YYYY-MM-DD. */
	date: string;
	/** The percent of the update buckets that get the release, 0 to 100. The download page ignores it. */
	rollout: number;
	/**
	 * The GitHub Release of the version (the tag `client-v<version>`). A preview build has no GitHub Release: its
	 * notes are the commits of the build.
	 */
	notes: string;
	/** When set, the release is withdrawn: the site does not offer or serve it. The text tells why. */
	rollback?: string;
	files: DownloadFile[];
};

export type Manifest = { releases: Release[] };

export const OSES: readonly Os[] = ["macos", "windows", "linux"];
export const ARCHES: readonly Arch[] = ["x86_64", "aarch64", "universal"];
export const BUNDLES: readonly Bundle[] = ["dmg", "app", "nsis", "deb", "rpm"];
export const CHANNELS: readonly Channel[] = ["stable", "preview"];

/** The repository of the GitHub Releases. Each release links to its tag here. */
export const RELEASES_URL = "https://github.com/jaredwray/asterra/releases/tag/";

/** The commits of the repository. The notes of a preview build are this text, then the commit of the build. */
export const COMMITS_URL = "https://github.com/jaredwray/asterra/commits/";

/** The bundles that each OS can have. */
const BUNDLES_OF: Record<Os, readonly Bundle[]> = {
	macos: ["dmg", "app"],
	windows: ["nsis"],
	linux: ["deb", "rpm"],
};

/** The file extension of each bundle. */
export const EXTENSION_OF: Record<Bundle, string> = {
	dmg: ".dmg",
	app: ".app.tar.gz",
	nsis: ".exe",
	deb: ".deb",
	rpm: ".rpm",
};

/** The files that each release has next to its bundles. The manifest does not list them. */
export const RELEASE_EXTRAS: readonly string[] = ["SHA256SUMS", "THIRD-PARTY-NOTICES.txt"];

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MD5 = /^[0-9a-f]{32}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const COMMIT = /^[0-9a-f]{40}$/;

export type Version = { major: number; minor: number; patch: number; pre: string[] };

/** Parses a semantic version with no build part. It returns null for any other text. */
export function parseVersion(text: string): Version | null {
	const match = VERSION.exec(text);
	if (!match) return null;
	const pre = match[4] ? match[4].split(".") : [];
	// A numeric identifier with a leading zero is not valid in a prerelease.
	if (pre.some((part) => /^0\d+$/.test(part))) return null;
	return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre };
}

/** Semantic version precedence: below zero when `a` comes before `b`. */
export function compareVersions(a: Version, b: Version): number {
	for (const key of ["major", "minor", "patch"] as const) {
		if (a[key] !== b[key]) return a[key] - b[key];
	}
	if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length;
	for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index++) {
		const left = a.pre[index];
		const right = b.pre[index];
		if (left === undefined) return -1;
		if (right === undefined) return 1;
		if (left === right) continue;
		const leftNumber = /^\d+$/.test(left);
		const rightNumber = /^\d+$/.test(right);
		if (leftNumber && rightNumber) return Number(left) - Number(right);
		if (leftNumber) return -1;
		if (rightNumber) return 1;
		return left < right ? -1 : 1;
	}
	return 0;
}

export class ManifestError extends Error {}

function fail(message: string): never {
	throw new ManifestError(`downloads.json: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], where: string): T {
	if (typeof value !== "string" || !allowed.includes(value as T)) fail(`${where} must be one of ${allowed.join(", ")}`);
	return value as T;
}

function parseFile(value: unknown, where: string): DownloadFile {
	if (!isRecord(value)) fail(`${where} must be an object`);
	const os = oneOf(value.os, OSES, `${where}.os`);
	const arch = oneOf(value.arch, ARCHES, `${where}.arch`);
	const bundle = oneOf(value.bundle, BUNDLES, `${where}.bundle`);
	const { name, size, sha256, md5, signed, sig, installer } = value;
	if (typeof installer !== "boolean") fail(`${where}.installer must be true or false`);
	if (!BUNDLES_OF[os].includes(bundle)) fail(`${where}: a ${os} file cannot be a ${bundle} bundle`);
	if (arch === "universal" && os !== "macos") fail(`${where}: only a macOS file can be universal`);
	if (bundle === "app" && installer) fail(`${where}: an app archive is not an installer`);
	if (bundle === "dmg" && !installer) fail(`${where}: a dmg is an installer`);
	if (bundle === "dmg" && sig !== undefined) fail(`${where}: a dmg cannot update the app`);
	if (typeof name !== "string" || !FILE_NAME.test(name)) fail(`${where}.name is not a safe file name`);
	if (!name.endsWith(EXTENSION_OF[bundle])) fail(`${where}.name must end with ${EXTENSION_OF[bundle]}`);
	if (RELEASE_EXTRAS.includes(name) || name.endsWith(".sig")) fail(`${where}.name is a reserved name`);
	if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) fail(`${where}.size must be bytes`);
	if (typeof sha256 !== "string" || !SHA256.test(sha256)) fail(`${where}.sha256 must be 64 lowercase hex digits`);
	if (typeof md5 !== "string" || !MD5.test(md5)) fail(`${where}.md5 must be 32 lowercase hex digits`);
	if (typeof signed !== "boolean") fail(`${where}.signed must be true or false`);
	if (sig !== undefined && (typeof sig !== "string" || sig.trim() === "")) fail(`${where}.sig must be the .sig text`);
	if (!installer && sig === undefined) fail(`${where}: a file that is not an installer needs a sig`);
	const file: DownloadFile = { os, arch, bundle, installer, name, size, sha256, md5, signed };
	if (typeof sig === "string") file.sig = sig;
	return file;
}

function parseRelease(value: unknown, where: string): Release {
	if (!isRecord(value)) fail(`${where} must be an object`);
	const { version, date, rollout, notes, rollback, files } = value;
	if (typeof version !== "string") fail(`${where}.version must be text`);
	const parsed = parseVersion(version);
	if (!parsed) fail(`${where}.version "${version}" is not a semantic version`);
	const channel = oneOf(value.channel, CHANNELS, `${where}.channel`);
	if (channel === "stable" && parsed.pre.length > 0) fail(`${where}: a stable release cannot be a prerelease`);
	if (channel === "preview" && parsed.pre.length === 0) fail(`${where}: a preview release must be a prerelease`);
	// Date.parse moves an impossible day (2026-02-31) to the next month, so compare the day that it gives back.
	const day = typeof date === "string" && DAY.test(date) ? new Date(`${date}T00:00:00Z`) : null;
	if (!day || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date) {
		fail(`${where}.date must be a real day, YYYY-MM-DD`);
	}
	if (typeof rollout !== "number" || !Number.isInteger(rollout) || rollout < 0 || rollout > 100) {
		fail(`${where}.rollout must be a whole number from 0 to 100`);
	}
	// The app does the same check before it accepts an update (crates/core/src/update.rs).
	const commits =
		channel === "preview" &&
		typeof notes === "string" &&
		notes.startsWith(COMMITS_URL) &&
		COMMIT.test(notes.slice(COMMITS_URL.length));
	if (notes !== `${RELEASES_URL}client-v${version}` && !commits) {
		fail(
			`${where}.notes must be ${RELEASES_URL}client-v${version}${channel === "preview" ? `, or ${COMMITS_URL}<commit>` : ""}`,
		);
	}
	if (rollback !== undefined && (typeof rollback !== "string" || rollback.trim() === "")) {
		fail(`${where}.rollback must be a reason`);
	}
	if (!Array.isArray(files) || files.length === 0) fail(`${where}.files must list at least one file`);
	const parsedFiles = files.map((file, index) => parseFile(file, `${where}.files[${index}]`));
	const names = new Set<string>();
	const slots = new Set<string>();
	for (const file of parsedFiles) {
		if (names.has(file.name)) fail(`${where}: the file ${file.name} is listed twice`);
		names.add(file.name);
		const slot = `${file.os}/${file.arch}/${file.bundle}`;
		if (slots.has(slot)) fail(`${where}: two files are for ${slot}`);
		slots.add(slot);
	}
	const release: Release = { version, channel, date, rollout, notes: notes as string, files: parsedFiles };
	if (typeof rollback === "string") release.rollback = rollback;
	return release;
}

/**
 * Parses and checks the manifest. The releases are in order, the newest first: each version is higher than the
 * version after it. To withdraw a release, give it a `rollback` reason. Do not move it or delete it.
 */
export function parseManifest(value: unknown): Manifest {
	if (!isRecord(value) || !Array.isArray(value.releases)) fail("the file must be { releases: [...] }");
	const releases = value.releases.map((release, index) => parseRelease(release, `releases[${index}]`));
	for (let index = 1; index < releases.length; index++) {
		const newer = releases[index - 1] as Release;
		const older = releases[index] as Release;
		const order = compareVersions(parseVersion(newer.version) as Version, parseVersion(older.version) as Version);
		if (order === 0) fail(`the version ${older.version} is listed twice`);
		if (order < 0)
			fail(`releases[${index}] (${older.version}) is higher than the release before it: list the newest first`);
	}
	return { releases };
}

/** The releases that the site offers: not withdrawn. */
export function liveReleases(manifest: Manifest): Release[] {
	return manifest.releases.filter((release) => release.rollback === undefined);
}

/** The newest live release of a channel. The preview channel also gets a stable release that is newer. */
export function latestRelease(manifest: Manifest, channel: Channel): Release | null {
	return liveReleases(manifest).find((release) => channel === "preview" || release.channel === "stable") ?? null;
}

/** The live release of a version, or null. */
export function findRelease(manifest: Manifest, version: string): Release | null {
	return liveReleases(manifest).find((release) => release.version === version) ?? null;
}

/** True when a file of `fileArch` runs on a computer of `arch`. A universal file runs on each Mac. */
export function archMatches(fileArch: Arch, arch: Arch): boolean {
	return fileArch === arch || fileArch === "universal";
}

/** The installers of a release, in the order of the page: macOS, Windows, Linux. */
export function installers(release: Release): DownloadFile[] {
	return release.files
		.filter((file) => file.installer)
		.sort((a, b) => OSES.indexOf(a.os) - OSES.indexOf(b.os) || ARCHES.indexOf(a.arch) - ARCHES.indexOf(b.arch));
}

/** The content type of a file that the route serves. */
export function contentTypeOf(name: string): string {
	if (name.endsWith(".deb")) return "application/vnd.debian.binary-package";
	if (name.endsWith(".rpm")) return "application/x-rpm";
	if (name.endsWith(".dmg")) return "application/x-apple-diskimage";
	if (name.endsWith(".exe")) return "application/vnd.microsoft.portable-executable";
	if (name.endsWith(".tar.gz")) return "application/gzip";
	if (name.endsWith(".txt") || name.endsWith(".sig") || name === "SHA256SUMS") return "text/plain; charset=utf-8";
	return "application/octet-stream";
}

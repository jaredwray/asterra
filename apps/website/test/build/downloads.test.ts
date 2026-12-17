import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DownloadView } from "../../src/components/DownloadView.tsx";
import {
	compareVersions,
	type DownloadFile,
	type Manifest,
	ManifestError,
	parseManifest,
	parseVersion,
	type Version,
} from "../../src/download/manifest.ts";
import { detectPlatform, pickInstallers } from "../../src/download/platform.ts";
import { findUpdate } from "../../src/download/update.ts";

// The download manifest (content/downloads.json), the platform choice and the page. A bad manifest must stop the
// build, so each rule of src/download/manifest.ts has a case here.

const HASH = "0".repeat(64);
const MD5 = "0".repeat(32);
const notes = (version: string) => `https://github.com/jaredwray/asterra/releases/tag/client-v${version}`;

function file(overrides: Partial<DownloadFile> = {}): DownloadFile {
	return {
		os: "linux",
		arch: "x86_64",
		bundle: "deb",
		installer: true,
		name: "Asterra_1.0.0_linux_x86_64.deb",
		size: 1000,
		sha256: HASH,
		md5: MD5,
		signed: false,
		...overrides,
	};
}

function release(version: string, files: unknown[] = [file()], extra: Record<string, unknown> = {}) {
	return { version, channel: "stable", date: "2026-12-01", rollout: 100, notes: notes(version), files, ...extra };
}

describe("content/downloads.json", () => {
	it("obeys the manifest rules", () => {
		const text = readFileSync(new URL("../../content/downloads.json", import.meta.url), "utf8");
		expect(() => parseManifest(JSON.parse(text))).not.toThrow();
	});
});

describe("parseManifest", () => {
	it("accepts a correct manifest, the newest release first", () => {
		const manifest = parseManifest({
			releases: [
				release("1.1.0-beta.1", [file({ name: "a.deb" })], { channel: "preview" }),
				release("1.0.0", [file({ sig: "c2ln" }), file({ bundle: "rpm", name: "b.rpm" })]),
			],
		});
		expect(manifest.releases.map((entry) => entry.version)).toEqual(["1.1.0-beta.1", "1.0.0"]);
	});

	const refusals: [string, unknown, RegExp][] = [
		["a file that is not { releases }", [], /releases/],
		["a version that is not semantic", { releases: [release("1.0")] }, /not a semantic version/],
		["a stable prerelease", { releases: [release("1.0.0-rc.1")] }, /stable release cannot be a prerelease/],
		[
			"a preview that is not a prerelease",
			{ releases: [release("1.0.0", [file()], { channel: "preview" })] },
			/preview release must be a prerelease/,
		],
		["a day that does not exist", { releases: [release("1.0.0", [file()], { date: "2026-02-31" })] }, /real day/],
		["a bad SHA-256", { releases: [release("1.0.0", [file({ sha256: "ABC" })])] }, /sha256/],
		["an uppercase SHA-256", { releases: [release("1.0.0", [file({ sha256: "A".repeat(64) })])] }, /sha256/],
		["no MD5", { releases: [release("1.0.0", [{ ...file(), md5: undefined }])] }, /md5/],
		["an MD5 that is a SHA-256", { releases: [release("1.0.0", [file({ md5: HASH })])] }, /md5/],
		["a file listed twice", { releases: [release("1.0.0", [file(), file({ arch: "aarch64" })])] }, /listed twice/],
		["two files for one slot", { releases: [release("1.0.0", [file(), file({ name: "c.deb" })])] }, /two files/],
		[
			"a file that is not an installer and has no sig",
			{ releases: [release("1.0.0", [file({ installer: false })])] },
			/needs a sig/,
		],
		[
			"a sig on a disk image",
			{
				releases: [
					release("1.0.0", [file({ os: "macos", arch: "universal", bundle: "dmg", name: "x.dmg", sig: "x" })]),
				],
			},
			/cannot update/,
		],
		[
			"an app archive as an installer",
			{
				releases: [
					release("1.0.0", [file({ os: "macos", arch: "universal", bundle: "app", name: "x.app.tar.gz", sig: "x" })]),
				],
			},
			/not an installer/,
		],
		["an empty sig", { releases: [release("1.0.0", [file({ sig: " " })])] }, /sig must be/],
		["a path in a file name", { releases: [release("1.0.0", [file({ name: "../x.deb" })])] }, /safe file name/],
		[
			"a reserved name",
			{ releases: [release("1.0.0", [file({ name: "x.deb.sig", bundle: "deb" })])] },
			/end with|reserved/,
		],
		["a wrong extension", { releases: [release("1.0.0", [file({ name: "x.rpm" })])] }, /end with .deb/],
		[
			"a bundle of a different OS",
			{ releases: [release("1.0.0", [file({ bundle: "dmg", name: "x.dmg" })])] },
			/cannot be a dmg/,
		],
		[
			"a universal file that is not for macOS",
			{ releases: [release("1.0.0", [file({ arch: "universal" })])] },
			/universal/,
		],
		["a rollout above 100", { releases: [release("1.0.0", [file()], { rollout: 101 })] }, /rollout/],
		[
			"notes that are not the GitHub release",
			{ releases: [release("1.0.0", [file()], { notes: "https://example.com" })] },
			/notes/,
		],
		[
			"the commits as the notes of a stable release",
			{
				releases: [
					release("1.0.0", [file()], { notes: `https://github.com/jaredwray/asterra/commits/${"a".repeat(40)}` }),
				],
			},
			/notes/,
		],
		[
			"the commits of a preview build with a short commit ID",
			{
				releases: [
					release("1.0.0-20261216051303", [file()], {
						channel: "preview",
						notes: "https://github.com/jaredwray/asterra/commits/abc1234",
					}),
				],
			},
			/notes/,
		],
		["an empty rollback reason", { releases: [release("1.0.0", [file()], { rollback: " " })] }, /rollback/],
		["a release with no file", { releases: [release("1.0.0", [])] }, /at least one file/],
		["a version listed twice", { releases: [release("1.0.0"), release("1.0.0")] }, /listed twice/],
		["a lower version before a higher one", { releases: [release("1.0.0"), release("1.1.0")] }, /newest first/],
		[
			"a prerelease before its release",
			{ releases: [release("1.0.0-beta.1", [file()], { channel: "preview" }), release("1.0.0")] },
			/newest first/,
		],
	];
	for (const [name, value, message] of refusals) {
		it(`refuses ${name}`, () => {
			expect(() => parseManifest(value)).toThrow(ManifestError);
			expect(() => parseManifest(value)).toThrow(message);
		});
	}
});

// fixtures/client/update-vectors.json holds the offers that the app accepts (crates/core/tests/update.rs reads the
// same file). The update route must build an offer of that form, or the app refuses each update.
describe("the offer of the update route", () => {
	type Vector = {
		name: string;
		current: string;
		channel: "stable" | "preview";
		version: string;
		url: string;
		notes: string;
		error: string | null;
	};
	const vectors = JSON.parse(
		readFileSync(new URL("../../../../fixtures/client/update-vectors.json", import.meta.url), "utf8"),
	) as { base: string; offers: Vector[] };

	it("is the offer that the app accepts in the shared vectors: the URL, the notes and the version", () => {
		const accepted = vectors.offers.filter((offer) => offer.error === null);
		expect(accepted.length).toBeGreaterThan(0);
		for (const vector of accepted) {
			const name = vector.url.slice(vector.url.lastIndexOf("/") + 1);
			const manifest = parseManifest({
				releases: [
					release(vector.version, [file({ name, sig: "c2ln" })], {
						channel: vector.version.includes("-") ? "preview" : "stable",
						notes: vector.notes,
					}),
				],
			});
			const offer = findUpdate(
				manifest,
				{
					channel: vector.channel,
					os: "linux",
					arch: "x86_64",
					bundle: "deb",
					current: parseVersion(vector.current) as Version,
					bucket: 0,
				},
				vectors.base,
			);
			expect(offer, vector.name).toMatchObject({ version: vector.version, url: vector.url, notes: vector.notes });
		}
	});
});

describe("compareVersions", () => {
	const order = [
		"0.9.9",
		"1.0.0-alpha",
		"1.0.0-alpha.1",
		"1.0.0-alpha.beta",
		"1.0.0-beta.2",
		"1.0.0-beta.11",
		"1.0.0-rc.1",
		"1.0.0",
		"1.0.1",
		"1.10.0",
	];
	it("follows the semantic version order", () => {
		for (let index = 1; index < order.length; index++) {
			const lower = parseVersion(order[index - 1] as string) as Version;
			const higher = parseVersion(order[index] as string) as Version;
			expect(compareVersions(lower, higher), `${order[index - 1]} < ${order[index]}`).toBeLessThan(0);
			expect(compareVersions(higher, lower)).toBeGreaterThan(0);
		}
	});

	it("refuses a build part, a leading zero and a v prefix", () => {
		for (const text of ["1.0.0+1", "01.0.0", "1.0.0-01", "v1.0.0", "1.0"]) expect(parseVersion(text), text).toBeNull();
	});
});

const MAC_SAFARI =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const WIN_FIREFOX = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0";
const LINUX_FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";
const LINUX_ARM = "Mozilla/5.0 (X11; Linux aarch64; rv:140.0) Gecko/20100101 Firefox/140.0";
const IPHONE =
	"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const ANDROID =
	"Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36";
const CHROMEBOOK =
	"Mozilla/5.0 (X11; CrOS x86_64 16000.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";

describe("detectPlatform", () => {
	const cases: [string, Parameters<typeof detectPlatform>[0], ReturnType<typeof detectPlatform>][] = [
		["a Mac from the UA string", { userAgent: MAC_SAFARI, maxTouchPoints: 0 }, { os: "macos", arch: null }],
		["an iPad that asks for the desktop site", { userAgent: MAC_SAFARI, maxTouchPoints: 5 }, null],
		[
			"a Mac from client hints",
			{ userAgent: MAC_SAFARI, uaPlatform: "macOS", uaArch: "arm" },
			{ os: "macos", arch: "aarch64" },
		],
		["Windows from the UA string", { userAgent: WIN_FIREFOX }, { os: "windows", arch: "x86_64" }],
		[
			"Windows on ARM from client hints",
			{ userAgent: WIN_FIREFOX, uaPlatform: "Windows", uaArch: "arm" },
			{ os: "windows", arch: "aarch64" },
		],
		["Linux x86-64", { userAgent: LINUX_FIREFOX }, { os: "linux", arch: "x86_64" }],
		["Linux ARM64", { userAgent: LINUX_ARM }, { os: "linux", arch: "aarch64" }],
		["an iPhone", { userAgent: IPHONE }, null],
		["an Android phone", { userAgent: ANDROID, uaPlatform: "Android" }, null],
		["a Chromebook", { userAgent: CHROMEBOOK, uaPlatform: "Chrome OS" }, null],
		["an unknown browser", { userAgent: "curl/8.0" }, null],
	];
	for (const [name, facts, expected] of cases) {
		it(`detects ${name}`, () => expect(detectPlatform(facts)).toEqual(expected));
	}
});

const FILES: DownloadFile[] = [
	file({ os: "macos", arch: "universal", bundle: "dmg", name: "m.dmg" }),
	file({ os: "windows", arch: "x86_64", bundle: "nsis", name: "w.exe" }),
	file({ os: "linux", arch: "x86_64", bundle: "deb", name: "l.deb" }),
	file({ os: "linux", arch: "x86_64", bundle: "rpm", name: "l.rpm" }),
	file({ os: "macos", arch: "universal", bundle: "app", installer: false, name: "u.app.tar.gz", sig: "s" }),
];

describe("pickInstallers", () => {
	it("gives each Mac the universal disk image", () => {
		expect(pickInstallers(FILES, { os: "macos", arch: null }).map((f) => f.name)).toEqual(["m.dmg"]);
		expect(pickInstallers(FILES, { os: "macos", arch: "aarch64" }).map((f) => f.name)).toEqual(["m.dmg"]);
	});

	it("gives Linux both packages and never an update file", () => {
		expect(pickInstallers(FILES, { os: "linux", arch: "x86_64" }).map((f) => f.name)).toEqual(["l.deb", "l.rpm"]);
	});

	it("gives no button for an arch with no file, or for no platform", () => {
		expect(pickInstallers(FILES, { os: "windows", arch: "aarch64" })).toEqual([]);
		expect(pickInstallers(FILES, null)).toEqual([]);
	});
});

function render(manifest: Manifest): string {
	return renderToStaticMarkup(createElement(DownloadView, { manifest }));
}

describe("the download page", () => {
	it("says that there is no release yet, with a link to the source", () => {
		const html = render({ releases: [] });
		expect(html).toContain("No release yet");
		expect(html).toContain("/tree/main/apps/client");
	});

	it("lists each installer with its link, size and SHA-256, with no script", () => {
		const manifest = parseManifest({
			releases: [
				release(
					"1.0.0",
					FILES.map((f) => ({ ...f, sha256: "a".repeat(64) })),
				),
			],
		});
		const html = render(manifest);
		for (const name of ["m.dmg", "w.exe", "l.deb", "l.rpm"]) expect(html).toContain(`href="/download/1.0.0/${name}"`);
		expect(html).not.toContain("/download/1.0.0/u.app.tar.gz");
		expect(html).toContain(`<code class="`);
		expect(html).toContain("a".repeat(64));
		expect(html).toContain("0.0 MB");
		expect(html).toContain(`href="${notes("1.0.0")}"`);
		expect(html).toContain('href="/download/1.0.0/SHA256SUMS"');
		// The picker renders a hint in place of the buttons until the script runs.
		expect(html).toContain("Select the file for your computer in the list below.");
	});

	it("shows the unsigned badge and the steps for an unsigned macOS or Windows installer only", () => {
		const unsigned = render(parseManifest({ releases: [release("1.0.0", FILES)] }));
		expect(unsigned).toContain("Unsigned preview");
		expect(unsigned).toContain("Open Anyway");
		expect(unsigned).toContain("Run anyway");
		expect(unsigned).toContain("no signature from Apple or Microsoft");
		expect(unsigned).not.toContain('role="alert"');
		const signed = render(
			parseManifest({
				releases: [
					release(
						"1.0.0",
						FILES.map((f) => (f.os === "linux" ? f : { ...f, signed: true })),
					),
				],
			}),
		);
		expect(signed).not.toContain("Unsigned preview");
		const macOnly = render(
			parseManifest({
				releases: [
					release(
						"1.0.0",
						FILES.map((f) => (f.os === "windows" ? { ...f, signed: true } : f)),
					),
				],
			}),
		);
		expect(macOnly).toContain("no signature from Apple.");
		expect(macOnly).not.toContain("Run anyway");
	});

	it("shows a newer preview next to the stable release, and hides a withdrawn release", () => {
		const html = render(
			parseManifest({
				releases: [
					release("1.2.0-beta.1", [file({ name: "p.deb" })], { channel: "preview" }),
					release("1.1.0", [file({ name: "w.deb" })], { rollback: "a crash on start" }),
					release("1.0.0", [file({ name: "s.deb" })]),
				],
			}),
		);
		expect(html).toContain("Asterra preview 1.2.0-beta.1");
		expect(html).toContain("/download/1.0.0/s.deb");
		expect(html).not.toContain("1.1.0");
		expect(html).toContain("The GitHub Release of Asterra 1.0.0 holds the same files");
	});

	it("shows a preview build when no release exists, with its commits and no GitHub Release", () => {
		const commits = "https://github.com/jaredwray/asterra/commits/3f9a1c2b4d5e6f708192a3b4c5d6e7f809a1b2c3";
		const html = render(
			parseManifest({
				releases: [release("0.2.0-20261217011224", [file({ name: "p.deb" })], { channel: "preview", notes: commits })],
			}),
		);
		expect(html).toContain("Asterra preview 0.2.0-20261217011224");
		expect(html).toContain('href="/download/0.2.0-20261217011224/p.deb"');
		expect(html).toContain(`href="${commits}"`);
		expect(html).toContain("Commits of this build");
		expect(html).not.toContain("Release notes");
		expect(html).not.toContain("GitHub Release");
		expect(html).not.toContain("No release yet");
	});
});

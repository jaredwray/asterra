import { describe, expect, it } from "vitest";
import { compareVersions, parseVersion, type Version } from "../../../apps/website/src/download/manifest.ts";
import {
	cargoVersion,
	describeFiles,
	planFiles,
	previewVersion,
	releaseEntry,
	sourceVersion,
} from "../src/client-files.ts";

// The build workflows name each bundle and write its downloads.json entry with this module. A wrong name
// breaks the version check of the app, and a stale file of an earlier build must never reach a release.

const LINUX = ["deb/Asterra_0.2.0_amd64.deb", "rpm/Asterra-0.2.0-1.x86_64.rpm", "appimage/ignored.AppImage"];
// The Tauri build makes the app as a folder, so the listing holds the files of the folder.
const MACOS = [
	"dmg/Asterra_0.2.0_universal.dmg",
	"macos/Asterra.app/Contents/Info.plist",
	"macos/Asterra.app/Contents/MacOS/Asterra",
];
const WINDOWS = ["nsis/Asterra_0.2.0_x64-setup.exe", "nsis/Asterra_0.2.0_x64-setup.exe.sig"];
const HASH = "b".repeat(64);
const MD5 = "c".repeat(32);

describe("planFiles", () => {
	it("names the Linux packages and makes them update files when the updater is on", () => {
		expect(planFiles("linux", "0.2.0", LINUX, true)).toEqual([
			{
				from: LINUX[0],
				to: "Asterra_0.2.0_linux_x86_64.deb",
				os: "linux",
				arch: "x86_64",
				bundle: "deb",
				installer: true,
				update: true,
				archive: false,
			},
			{
				from: LINUX[1],
				to: "Asterra_0.2.0_linux_x86_64.rpm",
				os: "linux",
				arch: "x86_64",
				bundle: "rpm",
				installer: true,
				update: true,
				archive: false,
			},
		]);
		expect(planFiles("linux", "0.2.0", LINUX, false).every((file) => !file.update)).toBe(true);
	});

	it("gives macOS a universal disk image, and packs the app folder as the update archive only with the updater", () => {
		expect(planFiles("macos", "0.2.0", MACOS, true)).toMatchObject([
			{ from: MACOS[0], to: "Asterra_0.2.0_macos_universal.dmg", installer: true, update: false, archive: false },
			{
				from: "macos/Asterra.app",
				to: "Asterra_0.2.0_macos_universal.app.tar.gz",
				installer: false,
				update: true,
				archive: true,
			},
		]);
		expect(planFiles("macos", "0.2.0", MACOS.slice(0, 1), false).map((file) => file.to)).toEqual([
			"Asterra_0.2.0_macos_universal.dmg",
		]);
	});

	it("names the Windows installer, and reads the rpm form of a prerelease", () => {
		expect(planFiles("windows", "0.2.0", WINDOWS, true).map((file) => file.to)).toEqual([
			"Asterra_0.2.0_windows_x86_64.exe",
		]);
		const pre = ["deb/Asterra_0.3.0-beta.1_amd64.deb", "rpm/Asterra-0.3.0~beta.1-1.x86_64.rpm"];
		expect(planFiles("linux", "0.3.0-beta.1", pre, false).map((file) => file.to)).toEqual([
			"Asterra_0.3.0-beta.1_linux_x86_64.deb",
			"Asterra_0.3.0-beta.1_linux_x86_64.rpm",
		]);
	});

	it("stops for a missing bundle, a bundle of a different version and a second bundle", () => {
		expect(() => planFiles("linux", "0.2.0", LINUX.slice(0, 1), false)).toThrow(/rpm/);
		expect(() => planFiles("windows", "0.2.1", WINDOWS, false)).toThrow(/found 0/);
		expect(() => planFiles("linux", "0.2.0", [...LINUX, "deb/Asterra_0.2.0_amd64 (1).deb"], false)).toThrow(/found 2/);
		expect(() => planFiles("macos", "0.2.0", MACOS.slice(0, 1), true)).toThrow(/macos\/\*\.app of 0\.2\.0, found 0/);
		// An archive that the release did not make is not the app. The release packs only the built folder.
		expect(() => planFiles("macos", "0.2.0", [MACOS[0] as string, "macos/Asterra.app.tar.gz"], true)).toThrow(
			/found 0/,
		);
		expect(() => planFiles("macos", "0.2.0", [...MACOS, "macos/Old.app/Contents/Info.plist"], true)).toThrow(/found 2/);
	});
});

describe("describeFiles and releaseEntry", () => {
	const planned = planFiles("macos", "0.2.0", MACOS, true);

	it("writes the size, the SHA-256, the MD5 and the sig of an update file, and signed only for macOS", () => {
		const files = describeFiles(
			planned,
			(name) => ({ size: name.length, sha256: HASH, md5: MD5, sig: name.endsWith(".gz") ? "c2ln\n" : null }),
			true,
		);
		expect(files[0]).toEqual({
			os: "macos",
			arch: "universal",
			bundle: "dmg",
			installer: true,
			name: "Asterra_0.2.0_macos_universal.dmg",
			size: 33,
			sha256: HASH,
			md5: MD5,
			signed: true,
		});
		expect(files[1]?.sig).toBe("c2ln");
		const windows = describeFiles(
			planFiles("windows", "0.2.0", WINDOWS, true),
			() => ({ size: 1, sha256: HASH, md5: MD5, sig: "c2ln" }),
			true,
		);
		expect(windows[0]?.signed).toBe(false);
	});

	it("stops when an update file has no sig", () => {
		expect(() => describeFiles(planned, () => ({ size: 1, sha256: HASH, md5: MD5, sig: null }), false)).toThrow(
			/needs its .sig/,
		);
	});

	it("puts a prerelease on the preview channel with rollout 0, and checks the entry with the website rules", () => {
		const files = describeFiles(
			planFiles("windows", "0.3.0-rc.1", ["nsis/Asterra_0.3.0-rc.1_x64-setup.exe"], false),
			() => ({ size: 1, sha256: HASH, md5: MD5, sig: null }),
			false,
		);
		expect(releaseEntry("0.3.0-rc.1", "2026-12-09", files)).toMatchObject({
			channel: "preview",
			rollout: 0,
			notes: "https://github.com/jaredwray/asterra/releases/tag/client-v0.3.0-rc.1",
		});
		expect(
			releaseEntry(
				"0.3.0",
				"2026-12-09",
				describeFiles(
					planFiles("windows", "0.3.0", ["nsis/Asterra_0.3.0_x64-setup.exe"], false),
					() => ({ size: 1, sha256: HASH, md5: MD5, sig: null }),
					false,
				),
			).channel,
		).toBe("stable");
		expect(() => releaseEntry("0.3.0", "9 December", files)).toThrow(/date/);
	});

	it("gives a preview build the commits of the build as its notes, and refuses them for a stable version", () => {
		const commit = "3f9a1c2b4d5e6f708192a3b4c5d6e7f809a1b2c3";
		const version = "0.3.0-20261216051303";
		const files = describeFiles(
			planFiles("windows", version, [`nsis/Asterra_${version}_x64-setup.exe`], false),
			() => ({ size: 1, sha256: HASH, md5: MD5, sig: null }),
			false,
		);
		expect(releaseEntry(version, "2026-12-16", files, commit)).toMatchObject({
			channel: "preview",
			notes: `https://github.com/jaredwray/asterra/commits/${commit}`,
		});
		expect(() => releaseEntry("0.3.0", "2026-12-16", files, commit)).toThrow(/notes/);
	});
});

describe("previewVersion", () => {
	const order = (a: string, b: string) => compareVersions(parseVersion(a) as Version, parseVersion(b) as Version);

	it("adds the UTC time of the build to the version of the source", () => {
		// 05:03:07 UTC is the day before in a time zone west of UTC, and it has a number below 10 in each part.
		expect(previewVersion("0.2.0", new Date("2026-01-02T05:03:07.900Z"))).toBe("0.2.0-20260102050307");
	});

	it("is lower than the release of the version, and a later build is higher than an earlier build", () => {
		const early = previewVersion("0.2.0", new Date("2026-12-16T05:13:03Z"));
		const late = previewVersion("0.2.0", new Date("2026-12-16T05:13:04Z"));
		expect(order(early, "0.2.0")).toBeLessThan(0);
		expect(order("0.1.9", early)).toBeLessThan(0);
		expect(order(early, late)).toBeLessThan(0);
	});

	// The release workflow reads the version with `sourceVersion`, and the preview workflow with `previewVersion`.
	it("refuses a source version that is a prerelease, is not a version, or is 0.0.0, for a release too", () => {
		for (const base of ["0.2.0-beta.1", "0.2", "v0.2.0", "0.0.0"]) {
			expect(() => previewVersion(base, new Date("2026-12-16T05:13:03Z")), base).toThrow(/cannot have a build/);
			expect(() => sourceVersion(base), base).toThrow(/cannot have a build/);
		}
		expect(sourceVersion("0.2.0")).toBe("0.2.0");
	});
});

describe("cargoVersion", () => {
	it("reads the version of [package], not the version of a different section", () => {
		const cargoToml = [
			"[workspace.package]",
			'version = "9.9.9"',
			"",
			"[package]",
			'name = "asterra-client"',
			'version = "0.2.0"',
			"",
			"[dependencies]",
			'version = "1.0.0"',
		].join("\n");
		expect(cargoVersion(cargoToml)).toBe("0.2.0");
		expect(() => cargoVersion('[dependencies]\nversion = "1.0.0"\n')).toThrow(/no version/);
	});
});

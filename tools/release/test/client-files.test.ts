import { describe, expect, it } from "vitest";
import { describeFiles, planFiles, releaseEntry } from "../src/client-files.ts";

// The release workflow names each bundle and writes its downloads.json entry with this module. A wrong name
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
});

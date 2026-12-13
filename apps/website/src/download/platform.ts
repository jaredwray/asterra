// The platform choice of the download page: which installer gets the primary button. The page lists each file,
// so a wrong guess or no guess (no script, a phone, an unknown browser) only removes the shortcut.

import { type Arch, archMatches, type DownloadFile, type Os } from "./manifest.ts";

export type Platform = { os: Os; arch: Exclude<Arch, "universal"> | null };

/** What the browser tells about the computer. `uaPlatform` and `uaArch` come from `navigator.userAgentData`. */
export type BrowserFacts = {
	userAgent: string;
	uaPlatform?: string | undefined;
	/** The `architecture` high-entropy value: "arm" or "x86". */
	uaArch?: string | undefined;
	maxTouchPoints?: number | undefined;
};

function archFromHint(hint: string | undefined): Platform["arch"] {
	if (hint === "arm") return "aarch64";
	if (hint === "x86") return "x86_64";
	return null;
}

function linuxArch(ua: string): Platform["arch"] {
	if (/aarch64|arm64/i.test(ua)) return "aarch64";
	if (/x86_64|amd64/i.test(ua)) return "x86_64";
	return null;
}

/** The OS and, when the browser tells it, the arch. Null for a phone, a tablet or an unknown OS. */
export function detectPlatform(facts: BrowserFacts): Platform | null {
	const ua = facts.userAgent;
	if (/Android|iPhone|iPad|iPod/i.test(ua)) return null;
	const hintArch = archFromHint(facts.uaArch);
	const platform = facts.uaPlatform?.toLowerCase();
	if (platform === "macos") return { os: "macos", arch: hintArch };
	if (platform === "windows") return { os: "windows", arch: hintArch ?? (/ARM64/i.test(ua) ? "aarch64" : "x86_64") };
	if (platform === "linux") return { os: "linux", arch: hintArch ?? linuxArch(ua) };
	if (platform === "chrome os") return null;
	if (/Macintosh|Mac OS X/.test(ua)) {
		// An iPad asks for the desktop site with a Mac user agent. It has a touch screen; a Mac does not.
		if ((facts.maxTouchPoints ?? 0) > 1) return null;
		// The user agent of a Mac with Apple silicon says Intel, so the arch is not known.
		return { os: "macos", arch: null };
	}
	if (/Windows NT/.test(ua)) return { os: "windows", arch: /ARM64/i.test(ua) ? "aarch64" : "x86_64" };
	if (/CrOS/.test(ua)) return null;
	if (/Linux/.test(ua)) return { os: "linux", arch: linuxArch(ua) };
	return null;
}

/**
 * The installers for the primary buttons: the files of the OS that run on the arch. When the arch is not known,
 * a universal file or an x86-64 file. Linux gets two buttons, the .deb and the .rpm, because the browser does
 * not tell the distribution.
 */
export function pickInstallers(files: readonly DownloadFile[], platform: Platform | null): DownloadFile[] {
	if (!platform) return [];
	const own = files.filter((file) => file.installer && file.os === platform.os);
	const arch = platform.arch ?? "x86_64";
	const fit = own.filter((file) => archMatches(file.arch, arch));
	return fit.length > 0 ? fit : platform.arch === null ? own.filter((file) => file.arch === "universal") : [];
}

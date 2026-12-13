// The words that the download page shows for a file.

import type { Arch, DownloadFile, Os } from "./manifest.ts";

export const OS_LABEL: Record<Os, string> = { macos: "macOS", windows: "Windows", linux: "Linux" };

export const ARCH_LABEL: Record<Arch, string> = {
	universal: "Apple silicon and Intel",
	x86_64: "x86-64",
	aarch64: "ARM64",
};

/** The kind of file: the words after the OS on a button. */
export function kindLabel(file: DownloadFile): string {
	if (file.bundle === "deb") return ".deb for Debian and Ubuntu";
	if (file.bundle === "rpm") return ".rpm for Fedora and openSUSE";
	if (file.bundle === "dmg") return "disk image (.dmg)";
	return "installer (.exe)";
}

/** The size in megabytes, with one decimal: "84.2 MB". */
export function sizeLabel(bytes: number): string {
	return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** True when the OS shows a warning for the file: an unsigned macOS or Windows installer. */
export function needsBypass(file: DownloadFile): boolean {
	return !file.signed && (file.os === "macos" || file.os === "windows");
}

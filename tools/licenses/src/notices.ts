// The third-party notices of the Asterra app: THIRD-PARTY-NOTICES.txt. The app ships it as a resource, and each
// release publishes it next to the installers. It holds the license text of each crate and each npm package of
// the app. A package with no license file gets the standard text of a license in its SPDX expression.

/** One third-party package and the license files that it ships. */
export interface NoticePackage {
	ecosystem: "crate" | "npm";
	name: string;
	version: string;
	/** The SPDX expression. The old form `MIT/Apache-2.0` is accepted. */
	license: string;
	authors: string[];
	repository: string | null;
	/** The license files of the package, by file name. */
	files: { name: string; text: string }[];
}

/**
 * A standard license text. `{{copyright}}` stands for the copyright line, which the generator writes from the
 * authors of the package.
 */
export type StandardTexts = Record<string, string>;

/** The order in which the generator picks a license of an OR expression for a package with no license file. */
export const PREFERENCE: readonly string[] = ["MIT", "Zlib", "BSD-3-Clause", "Apache-2.0", "MPL-2.0"];

/**
 * The licenses of an expression that a package can use alone: the parts of an expression of only ORs. An
 * expression with an AND gives none, so such a package must ship its license files.
 */
export function alternatives(expression: string): string[] {
	const flat = expression.split("/").join(" OR ").replace(/[()]/g, " ");
	if (/\sAND\s/.test(flat)) return [];
	return flat
		.split(/\s+OR\s+/)
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
}

/**
 * Finds a standard text for each license id among the packages: a package whose expression is that one id, and
 * which ships exactly one license file. So the full text of a long license (Apache-2.0, MPL-2.0) comes from a
 * package that uses it, and this tool keeps no copy.
 */
export function standardTextsFrom(packages: readonly NoticePackage[], ids: readonly string[]): StandardTexts {
	const found: StandardTexts = {};
	for (const id of ids) {
		const source = [...packages]
			.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
			.find((item) => item.license.trim() === id && item.files.length === 1);
		if (source?.files[0]) found[id] = source.files[0].text;
	}
	return found;
}

function copyrightOf(item: NoticePackage): string {
	const holders = item.authors.map((author) => author.replace(/\s*<[^>]*>/, "").trim()).filter(Boolean);
	return `Copyright (c) the authors of ${item.name}${holders.length > 0 ? `: ${holders.join(", ")}` : ""}`;
}

const RULE = "=".repeat(78);

/**
 * Writes the notices. The packages are sorted by ecosystem, name and version. A text that is the same as a text
 * earlier in the file is written one time, and the later packages name the first one. It throws when a package
 * has no license file and no license of its expression has a standard text: then a person must add the text.
 */
export function buildNotices(packages: readonly NoticePackage[], standard: StandardTexts, title: string): string {
	const sorted = [...packages].sort(
		(a, b) =>
			a.ecosystem.localeCompare(b.ecosystem) || a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
	);
	const seen = new Map<string, string>();
	const out: string[] = [
		title,
		"",
		"Asterra includes the third-party software below. Each part keeps its own license. This file gives each",
		"license as the package ships it, or the standard text of a license that the package offers.",
		"",
	];
	const missing: string[] = [];
	for (const item of sorted) {
		const id = `${item.ecosystem === "crate" ? "crate" : "npm"} ${item.name} ${item.version}`;
		out.push(RULE, `${id}`, `License: ${item.license}`);
		if (item.repository) out.push(`Source: ${item.repository}`);
		out.push("");
		let texts = item.files.map((file) => ({ label: file.name, text: file.text.trim() }));
		if (texts.length === 0) {
			const choice = PREFERENCE.find((license) => alternatives(item.license).includes(license) && standard[license]);
			if (!choice) {
				missing.push(`${id} (${item.license})`);
				continue;
			}
			const text = (standard[choice] as string).replace("{{copyright}}", copyrightOf(item)).trim();
			texts = [{ label: `the standard ${choice} text (the package has no license file)`, text }];
		}
		for (const { label, text } of texts) {
			const first = seen.get(text);
			if (first) {
				out.push(`${label}: the same text as ${first}.`, "");
				continue;
			}
			seen.set(text, `${label} of ${id}`);
			out.push(`${label}:`, "", text, "");
		}
	}
	if (missing.length > 0) {
		throw new Error(`These packages have no license file and no standard text:\n- ${missing.join("\n- ")}`);
	}
	return `${out.join("\n").trimEnd()}\n`;
}

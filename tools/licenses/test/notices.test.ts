import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { alternatives, buildNotices, type NoticePackage, standardTextsFrom } from "../src/notices.ts";

// THIRD-PARTY-NOTICES.txt ships in the app and next to each release. A package must never lose its license text,
// and a package with no license file must get a real text, not only its SPDX name.

function crate(
	name: string,
	license: string,
	files: NoticePackage["files"] = [],
	authors: string[] = [],
): NoticePackage {
	return { ecosystem: "crate", name, version: "1.0.0", license, authors, repository: null, files };
}

const MIT = readFileSync(new URL("../texts/MIT.txt", import.meta.url), "utf8");

describe("alternatives", () => {
	it("splits the top-level ORs, reads the slash form and leaves out an AND part", () => {
		expect(alternatives("MIT OR Apache-2.0")).toEqual(["MIT", "Apache-2.0"]);
		expect(alternatives("MIT/Apache-2.0")).toEqual(["MIT", "Apache-2.0"]);
		expect(alternatives("(MIT OR Apache-2.0) AND Unicode-3.0")).toEqual([]);
		expect(alternatives("Zlib OR Apache-2.0 OR MIT")).toEqual(["Zlib", "Apache-2.0", "MIT"]);
	});
});

describe("buildNotices", () => {
	it("writes each license file of a package, and a repeated text one time", () => {
		const text = buildNotices(
			[
				crate("b", "Apache-2.0", [{ name: "LICENSE", text: "APACHE TEXT" }]),
				crate("a", "Apache-2.0", [{ name: "LICENSE-APACHE", text: "APACHE TEXT\n" }]),
				{ ...crate("react", "MIT", [{ name: "LICENSE", text: "Copyright Meta" }]), ecosystem: "npm" },
			],
			{},
			"Notices",
		);
		expect(text.indexOf("crate a 1.0.0")).toBeLessThan(text.indexOf("crate b 1.0.0"));
		expect(text.indexOf("crate b 1.0.0")).toBeLessThan(text.indexOf("npm react 1.0.0"));
		expect(text.match(/APACHE TEXT/g)).toHaveLength(1);
		expect(text).toContain("LICENSE: the same text as LICENSE-APACHE of crate a 1.0.0.");
		expect(text).toContain("Copyright Meta");
	});

	it("gives a package with no license file the standard text of a license that it offers, with its authors", () => {
		const text = buildNotices(
			[crate("objc2", "Zlib OR Apache-2.0 OR MIT", [], ["Mads Marquart <mads@example.com>"])],
			{ MIT },
			"Notices",
		);
		expect(text).toContain("the standard MIT text (the package has no license file):");
		expect(text).toContain("Copyright (c) the authors of objc2: Mads Marquart");
		expect(text).not.toContain("mads@example.com");
		expect(text).toContain("Permission is hereby granted, free of charge");
	});

	it("stops when a package has no license file and no license of its expression has a text", () => {
		expect(() => buildNotices([crate("x", "MPL-2.0")], { MIT }, "Notices")).toThrow(/crate x 1.0.0 \(MPL-2.0\)/);
	});
});

describe("standardTextsFrom", () => {
	it("takes the text of a package that uses only that license and ships one file", () => {
		const packages = [
			crate("two-files", "MPL-2.0", [
				{ name: "LICENSE", text: "one" },
				{ name: "NOTICE", text: "two" },
			]),
			crate("dual", "MIT OR MPL-2.0", [{ name: "LICENSE", text: "dual" }]),
			crate("cssparser", "MPL-2.0", [{ name: "LICENSE", text: "MPL TEXT" }]),
		];
		expect(standardTextsFrom(packages, ["MPL-2.0", "Apache-2.0"])).toEqual({ "MPL-2.0": "MPL TEXT" });
	});
});

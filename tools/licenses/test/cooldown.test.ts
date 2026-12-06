import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

// SECURITY.md promises a 7-day cooldown for npm packages and for crates. A change that removes either one must
// fail here, so it gets the review of the maintainer.
it("keeps the strict 7-day cooldown of pnpm and of cargo", () => {
	const pnpm = read("pnpm-workspace.yaml");
	expect(pnpm).toMatch(/^minimumReleaseAge: 10080\b/m);
	expect(pnpm).toMatch(/^minimumReleaseAgeStrict: true\b/m);
	const cargo = read(".cargo/config.toml");
	expect(cargo).toMatch(/^\[registry\]$/m);
	expect(cargo).toMatch(/^global-min-publish-age = "7 days"$/m);
	expect(cargo).not.toMatch(/incompatible-publish-age/i);
});

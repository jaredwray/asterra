import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const read = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8")) as { version: string };

// The release uses the version of tools/cli, the web app shows the version of the root, and the MCP server
// gives the version of apps/dock. A release that changes only one of them shows people an incorrect version.
it("gives each package of the repository the version of the release", () => {
	const paths = globSync(["package.json", "{apps,packages,tools}/*/package.json", "e2e/package.json"], { cwd: root });
	expect(paths).toEqual(expect.arrayContaining(["package.json", "apps/dock/package.json", "tools/cli/package.json"]));
	const { version } = read("tools/cli/package.json");
	const different = paths.filter((path) => read(path).version !== version);
	expect(different).toEqual([]);
});

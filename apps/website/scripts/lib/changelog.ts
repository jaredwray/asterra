import { copyFile, cp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { copyTheme } from "./docs.ts";
import { APP_DIR, STAGING_DIR } from "./paths.ts";

/** Builds the docula site of the changelog in `siteDir` (default .docula/changelog-site) from content/changelog. */
export async function prepareChangelog(siteDir = path.join(STAGING_DIR, "changelog-site")): Promise<string> {
	await rm(siteDir, { recursive: true, force: true });
	await mkdir(siteDir, { recursive: true });
	await cp(path.join(APP_DIR, "content/changelog"), path.join(siteDir, "changelog"), { recursive: true });
	await copyTheme(siteDir);
	await copyFile(path.join(APP_DIR, "docula/changelog.config.mjs"), path.join(siteDir, "docula.config.mjs"));
	return siteDir;
}

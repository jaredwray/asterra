import path from "node:path";
import { fileURLToPath } from "node:url";

/** The folder of the website app (apps/website). */
export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
/** The root of the repository. */
export const REPO_DIR = path.resolve(APP_DIR, "../..");
export const PUBLIC_DIR = path.join(APP_DIR, "public");
export const STAGING_DIR = path.join(APP_DIR, ".docula");

import { entryScriptOf } from "../lib/newVersion.ts";

// The file list of a build of the web app (`apps/client/README.md` › The saved app). The build writes it, and the
// service worker of offline mode reads it. It has no DOM, so apps/web/test checks it.

/** The path of the file list of the build. */
export const BUILD_MANIFEST_PATH = "/asterra-build.json";

/** The path of the service worker of offline mode. Its scope is the root of the origin. */
export const OFFLINE_WORKER_PATH = "/offline-sw.js";

/** The version of the format of the file list. */
export const BUILD_MANIFEST_VERSION = 1;

/** One file of a build: a path under `/assets/` and the SHA-256 of its bytes, as lowercase hex. */
export interface BuildFile {
	path: string;
	sha256: string;
}

/**
 * The file list of a build. `build` is the build id: the path of the entry script, which has a hash in its name.
 * The page (`/`) has no hash in the list: a zone feature of Cloudflare can change the bytes of HTML. The service
 * worker accepts a page when its entry script is `build`.
 */
export interface BuildManifest {
	v: typeof BUILD_MANIFEST_VERSION;
	build: string;
	files: BuildFile[];
}

const HEX_64 = /^[0-9a-f]{64}$/;
/** A file of the build: `/assets/` and a name of letters, digits, "-", "_" and ".". */
const ASSET_PATH = /^\/assets\/[A-Za-z0-9_.-]+$/;

/** The SHA-256 of bytes, as lowercase hex. */
export async function sha256Hex(bytes: ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Reads a file list. A value of a different shape gives null: the device then keeps no build. */
export function parseBuildManifest(value: unknown): BuildManifest | null {
	if (typeof value !== "object" || value === null) return null;
	const { v, build, files } = value as Record<string, unknown>;
	if (v !== BUILD_MANIFEST_VERSION || typeof build !== "string" || !ASSET_PATH.test(build)) return null;
	if (!Array.isArray(files) || files.length > 2000) return null;
	const checked: BuildFile[] = [];
	for (const file of files) {
		if (typeof file !== "object" || file === null) return null;
		const { path, sha256 } = file as Record<string, unknown>;
		if (typeof path !== "string" || !ASSET_PATH.test(path)) return null;
		if (typeof sha256 !== "string" || !HEX_64.test(sha256)) return null;
		checked.push({ path, sha256 });
	}
	if (!checked.some((file) => file.path === build)) return null;
	return { v: BUILD_MANIFEST_VERSION, build, files: checked };
}

/**
 * Makes the file list of a build from its `index.html` and its files. Only the files under `/assets/` go in the
 * list. Throws when the page has no entry script under `/assets/`.
 */
export async function buildManifest(
	indexHtml: string,
	files: readonly { path: string; bytes: Uint8Array<ArrayBuffer> }[],
): Promise<BuildManifest> {
	const build = entryScriptOf(indexHtml);
	if (build === null || !ASSET_PATH.test(build)) throw new Error("index.html has no entry script under /assets/.");
	const listed: BuildFile[] = [];
	for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
		if (!ASSET_PATH.test(file.path)) continue;
		listed.push({ path: file.path, sha256: await sha256Hex(file.bytes) });
	}
	const manifest = parseBuildManifest({ v: BUILD_MANIFEST_VERSION, build, files: listed });
	if (!manifest) throw new Error("The file list of the build is not valid.");
	return manifest;
}

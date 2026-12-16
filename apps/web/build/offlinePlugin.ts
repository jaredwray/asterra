import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build, type Plugin } from "vite";
import { BUILD_MANIFEST_PATH, buildManifest, OFFLINE_WORKER_PATH } from "../src/offline/buildManifest.ts";

/**
 * The build of offline mode (`apps/client/README.md` › The saved app). After the app build, it:
 *
 * 1. builds the service worker (`src/offline/sw.ts`) as one script with no import, at `/offline-sw.js`;
 * 2. writes the file list of the build, with the SHA-256 of each file under `/assets/`, at `/asterra-build.json`.
 *
 * A second entry of the app build would share chunks with the app, and a service worker with imports must be a
 * module worker. So the worker has a build of its own.
 */
export function offlineBuild(): Plugin {
	let root = "";
	let outDir = "";
	return {
		name: "asterra-offline",
		apply: "build",
		configResolved(config) {
			root = config.root;
			outDir = resolve(config.root, config.build.outDir);
		},
		async closeBundle() {
			await build({
				configFile: false,
				root,
				logLevel: "warn",
				publicDir: false,
				build: {
					outDir,
					emptyOutDir: false,
					copyPublicDir: false,
					sourcemap: false,
					lib: {
						entry: resolve(root, "src/offline/sw.ts"),
						formats: ["iife"],
						name: "asterraOfflineWorker",
						fileName: () => OFFLINE_WORKER_PATH.slice(1),
					},
				},
			});
			const assets = join(outDir, "assets");
			const names = (await readdir(assets, { withFileTypes: true }))
				.filter((entry) => entry.isFile())
				.map((entry) => entry.name);
			const files = await Promise.all(
				names.map(async (name) => ({
					path: `/assets/${name}`,
					bytes: new Uint8Array(await readFile(join(assets, name))),
				})),
			);
			const manifest = await buildManifest(await readFile(join(outDir, "index.html"), "utf8"), files);
			await writeFile(join(outDir, BUILD_MANIFEST_PATH.slice(1)), `${JSON.stringify(manifest)}\n`);
		},
	};
}

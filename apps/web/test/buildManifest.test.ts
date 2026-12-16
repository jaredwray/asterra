import { describe, expect, it } from "vitest";
import { buildManifest, parseBuildManifest, sha256Hex } from "../src/offline/buildManifest.ts";

// The file list of a build of the web app (`build/offlinePlugin.ts` writes it, the service worker reads it). A
// wrong list makes the service worker keep a file that is not of the build, or keep no build.

const bytes = (text: string) => new TextEncoder().encode(text);
const INDEX = '<html><head><script type="module" crossorigin src="/assets/index-abc.js"></script></head></html>';

describe("the file list of a build", () => {
	it("lists only the files under /assets/ with their hashes, and takes the build id from the page", async () => {
		const manifest = await buildManifest(INDEX, [
			{ path: "/assets/index-abc.js", bytes: bytes("entry") },
			{ path: "/assets/Mail-1.css", bytes: bytes("css") },
			{ path: "/chat-push.js", bytes: bytes("push") },
			{ path: "/offline-sw.js", bytes: bytes("sw") },
		]);
		expect(manifest).toEqual({
			v: 1,
			build: "/assets/index-abc.js",
			files: [
				{ path: "/assets/Mail-1.css", sha256: await sha256Hex(bytes("css")) },
				{ path: "/assets/index-abc.js", sha256: await sha256Hex(bytes("entry")) },
			],
		});
		expect(parseBuildManifest(JSON.parse(JSON.stringify(manifest)))).toEqual(manifest);
	});

	it("refuses a list of a different shape: the answer of the page, a path outside /assets/, a bad hash", async () => {
		const good = await buildManifest(INDEX, [{ path: "/assets/index-abc.js", bytes: bytes("entry") }]);
		const file = good.files[0];
		for (const value of [
			"<!doctype html>",
			null,
			{ ...good, v: 2 },
			{ ...good, build: "/assets/missing.js" },
			{ ...good, files: [{ ...file, path: "/api/v1/account" }] },
			{ ...good, files: [{ ...file, path: "/assets/../api/x" }] },
			{ ...good, files: [{ ...file, sha256: "ABC" }] },
		]) {
			expect(parseBuildManifest(value), JSON.stringify(value)).toBeNull();
		}
		await expect(buildManifest("<html></html>", [])).rejects.toThrow(/entry script/);
	});
});

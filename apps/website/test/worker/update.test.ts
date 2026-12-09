import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { DownloadFile, Manifest, Release } from "../../src/download/manifest.ts";
import { type DownloadEnv, handleDownload } from "../../src/download/route.ts";

// The update route of the Tauri updater. It reads only the manifest, so each test gives its own.

const testEnv = env as unknown as DownloadEnv;
const HASH = "a".repeat(64);

function update(
	version: string,
	os: DownloadFile["os"],
	arch: DownloadFile["arch"],
	bundle: DownloadFile["bundle"],
): DownloadFile {
	const ext = { app: ".app.tar.gz", nsis: ".exe", deb: ".deb", rpm: ".rpm", dmg: ".dmg" }[bundle];
	return {
		os,
		arch,
		bundle,
		installer: bundle !== "app",
		name: `Asterra_${version}_${os}_${arch}${ext}`,
		size: 10,
		sha256: HASH,
		md5: "b".repeat(32),
		signed: false,
		sig: `sig-${version}-${os}`,
	};
}

function release(version: string, extra: Partial<Release> = {}): Release {
	return {
		version,
		channel: "stable",
		date: "2026-12-01",
		rollout: 100,
		notes: `https://github.com/jaredwray/asterra/releases/tag/client-v${version}`,
		files: [
			update(version, "macos", "universal", "app"),
			update(version, "windows", "x86_64", "nsis"),
			update(version, "linux", "x86_64", "deb"),
		],
		...extra,
	};
}

async function check(manifest: Manifest, path: string, init?: RequestInit): Promise<Response> {
	const response = await handleDownload(
		new Request(`https://dev.asterra.org/download/update/${path}`, init),
		testEnv,
		manifest,
	);
	if (!response) throw new Error("not a download path");
	return response;
}

const MANIFEST: Manifest = {
	releases: [release("1.3.0-beta.1", { channel: "preview" }), release("1.2.0"), release("1.1.0")],
};

describe("the update route", () => {
	it("offers the newest stable release in the Tauri JSON, with a file URL on the same origin", async () => {
		const response = await check(MANIFEST, "stable/windows/x86_64/nsis/1.1.0?b=42");
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(await response.json()).toEqual({
			version: "1.2.0",
			url: "https://dev.asterra.org/download/1.2.0/Asterra_1.2.0_windows_x86_64.exe",
			signature: "sig-1.2.0-windows",
			notes: "https://github.com/jaredwray/asterra/releases/tag/client-v1.2.0",
			pub_date: "2026-12-01T00:00:00Z",
		});
	});

	it("gives a Mac of each arch the universal archive", async () => {
		for (const arch of ["aarch64", "x86_64"]) {
			const body = (await (await check(MANIFEST, `stable/darwin/${arch}/app/1.1.0?b=0`)).json()) as { url: string };
			expect(body.url).toBe("https://dev.asterra.org/download/1.2.0/Asterra_1.2.0_macos_universal.app.tar.gz");
		}
	});

	it("gives the preview channel the prerelease, and never gives it to the stable channel", async () => {
		const preview = (await (await check(MANIFEST, "preview/linux/x86_64/deb/1.2.0?b=0")).json()) as { version: string };
		expect(preview.version).toBe("1.3.0-beta.1");
		const stable = await check(MANIFEST, "stable/linux/x86_64/deb/1.2.0?b=0");
		expect(stable.status).toBe(204);
	});

	it("answers 204 for the newest version, for a higher version (no downgrade) and for a bundle with no file", async () => {
		for (const path of [
			"stable/linux/x86_64/deb/1.2.0?b=0",
			"stable/linux/x86_64/deb/2.0.0?b=0",
			"stable/linux/x86_64/rpm/1.1.0?b=0",
			"stable/linux/aarch64/deb/1.1.0?b=0",
		]) {
			const response = await check(MANIFEST, path);
			expect(response.status, path).toBe(204);
			expect(response.headers.get("Cache-Control")).toBe("no-store");
		}
	});

	it("offers a release in rollout only to the buckets below the rollout, and the older release to the others", async () => {
		const manifest: Manifest = { releases: [release("1.2.0", { rollout: 25 }), release("1.1.0")] };
		const inside = (await (await check(manifest, "stable/windows/x86_64/nsis/1.0.0?b=24")).json()) as {
			version: string;
		};
		expect(inside.version).toBe("1.2.0");
		const outside = (await (await check(manifest, "stable/windows/x86_64/nsis/1.0.0?b=25")).json()) as {
			version: string;
		};
		expect(outside.version).toBe("1.1.0");
		expect((await check(manifest, "stable/windows/x86_64/nsis/1.1.0?b=25")).status).toBe(204);
		// Check now sends b=0, so it gets each release that has a rollout above 0.
		const halted: Manifest = { releases: [release("1.2.0", { rollout: 0 })] };
		expect((await check(halted, "stable/windows/x86_64/nsis/1.1.0?b=0")).status).toBe(204);
	});

	it("does not offer a withdrawn release", async () => {
		const manifest: Manifest = { releases: [release("1.2.0", { rollback: "a crash on start" }), release("1.1.0")] };
		const body = (await (await check(manifest, "stable/windows/x86_64/nsis/1.0.0?b=0")).json()) as { version: string };
		expect(body.version).toBe("1.1.0");
	});

	it("answers 400 to a malformed request", async () => {
		for (const path of [
			"beta/windows/x86_64/nsis/1.1.0?b=0",
			"stable/android/x86_64/nsis/1.1.0?b=0",
			"stable/windows/i686/nsis/1.1.0?b=0",
			"stable/windows/x86_64/msi/1.1.0?b=0",
			"stable/windows/x86_64/deb/1.1.0?b=0",
			"stable/windows/x86_64/nsis/1.1?b=0",
			"stable/windows/x86_64/nsis/1.1.0",
			"stable/windows/x86_64/nsis/1.1.0?b=100",
			"stable/windows/x86_64/nsis/1.1.0/extra?b=0",
		]) {
			const response = await check(MANIFEST, path);
			expect(response.status, path).toBe(400);
			await response.arrayBuffer();
		}
	});

	it("answers 405 to a POST", async () => {
		const response = await check(MANIFEST, "stable/windows/x86_64/nsis/1.1.0?b=0", { method: "POST" });
		expect(response.status).toBe(405);
	});
});

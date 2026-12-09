import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { Manifest } from "../../src/download/manifest.ts";
import { type DownloadEnv, handleDownload } from "../../src/download/route.ts";

// The file route against a real local R2. The manifest is the allowlist: each test changes either the manifest or
// the bucket, and checks the status and the headers that a browser and a download tool read.

const testEnv = env as unknown as DownloadEnv;
const BYTES = new TextEncoder().encode("0123456789abcdefghij"); // 20 bytes
const NAME = "Asterra_1.2.0_linux_x86_64.deb";

async function sha256(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

let manifest: Manifest;

function release(version: string, files: Manifest["releases"][number]["files"], rollback?: string) {
	return {
		version,
		channel: "stable" as const,
		date: "2026-12-01",
		rollout: 100,
		notes: `https://github.com/jaredwray/asterra/releases/tag/client-v${version}`,
		files,
		...(rollback ? { rollback } : {}),
	};
}

beforeAll(async () => {
	const hash = await sha256(BYTES);
	const file = {
		os: "linux",
		arch: "x86_64",
		bundle: "deb",
		installer: true,
		name: NAME,
		size: 20,
		sha256: hash,
		signed: false,
	} as const;
	manifest = {
		releases: [
			release("1.2.0", [
				// The installer is also the update file, so its .sig is served.
				{ ...file, sig: "c2ln" },
				// Listed, but the bucket holds different bytes of the same size.
				{ ...file, bundle: "rpm", name: "Asterra_1.2.0_linux_x86_64.rpm" },
				// Listed with a size that the object does not have.
				{ ...file, os: "windows", bundle: "nsis", name: "Asterra_1.2.0_windows_x86_64.exe", size: 21 },
			]),
			release("1.1.0", [{ ...file, name: "Asterra_1.1.0_linux_x86_64.deb" }], "a crash on start"),
		],
	};
	await testEnv.DOWNLOADS.put(`client/1.2.0/${NAME}`, BYTES, { sha256: hash });
	await testEnv.DOWNLOADS.put(`client/1.2.0/${NAME}.sig`, "c2ln");
	await testEnv.DOWNLOADS.put("client/1.2.0/Asterra_1.2.0_linux_x86_64.rpm.sig", "c2ln");
	await testEnv.DOWNLOADS.put("client/1.2.0/SHA256SUMS", `${hash}  ${NAME}\n`);
	await testEnv.DOWNLOADS.put("client/1.2.0/Asterra_1.2.0_linux_x86_64.rpm", "ABCDEFGHIJKLMNOPQRST", {
		sha256: await sha256(new TextEncoder().encode("ABCDEFGHIJKLMNOPQRST")),
	});
	await testEnv.DOWNLOADS.put("client/1.2.0/Asterra_1.2.0_windows_x86_64.exe", BYTES);
	await testEnv.DOWNLOADS.put("client/1.2.0/unlisted.deb", BYTES);
	await testEnv.DOWNLOADS.put("client/1.1.0/Asterra_1.1.0_linux_x86_64.deb", BYTES, { sha256: hash });
});

/** Reads a binary body as text. Response.text() logs a warning for a binary content type. */
async function bytesOf(response: Response): Promise<string> {
	return new TextDecoder().decode(await response.arrayBuffer());
}

async function call(path: string, init?: RequestInit): Promise<Response> {
	const response = await handleDownload(new Request(`https://dev.asterra.org${path}`, init), testEnv, manifest);
	if (!response) throw new Error(`${path} was not a download path`);
	return response;
}

describe("the file route", () => {
	it("serves a listed file as an immutable attachment with its length and ETag", async () => {
		const response = await call(`/download/1.2.0/${NAME}`);
		expect(response.status).toBe(200);
		expect(await bytesOf(response)).toBe("0123456789abcdefghij");
		expect(response.headers.get("Content-Type")).toBe("application/vnd.debian.binary-package");
		expect(response.headers.get("Content-Disposition")).toBe(`attachment; filename="${NAME}"`);
		expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
		expect(response.headers.get("Content-Length")).toBe("20");
		expect(response.headers.get("Accept-Ranges")).toBe("bytes");
		expect(response.headers.get("ETag")).toMatch(/^"[0-9a-f]+"$/);
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
	});

	it("answers HEAD with the headers and no body", async () => {
		const response = await call(`/download/1.2.0/${NAME}`, { method: "HEAD" });
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Length")).toBe("20");
		expect(await bytesOf(response)).toBe("");
	});

	it("serves one byte range with 206 and Content-Range, so a stopped download can continue", async () => {
		const middle = await call(`/download/1.2.0/${NAME}`, { headers: { Range: "bytes=5-9" } });
		expect(middle.status).toBe(206);
		expect(middle.headers.get("Content-Range")).toBe("bytes 5-9/20");
		expect(middle.headers.get("Content-Length")).toBe("5");
		expect(await bytesOf(middle)).toBe("56789");
		const tail = await call(`/download/1.2.0/${NAME}`, { headers: { Range: "bytes=-3" } });
		expect(await bytesOf(tail)).toBe("hij");
		const open = await call(`/download/1.2.0/${NAME}`, { headers: { Range: "bytes=18-" } });
		expect(open.headers.get("Content-Range")).toBe("bytes 18-19/20");
	});

	it("answers 416 for a range after the end of the file", async () => {
		const response = await call(`/download/1.2.0/${NAME}`, { headers: { Range: "bytes=20-30" } });
		expect(response.status).toBe(416);
		expect(response.headers.get("Content-Range")).toBe("bytes */20");
	});

	it("sends the whole file for a range that it cannot serve, and for an If-Range that does not match", async () => {
		for (const headers of [
			{ Range: "bytes=0-1,4-5" },
			{ Range: "bytes=0-1", "If-Range": '"old"' },
			{ Range: "bytes=0-1", "If-Range": "Wed, 09 Dec 2026 00:00:00 GMT" },
		]) {
			const response = await call(`/download/1.2.0/${NAME}`, { headers });
			expect(response.status).toBe(200);
			expect(await bytesOf(response)).toBe("0123456789abcdefghij");
		}
	});

	// A download manager resumes with If-Range. A match must give the rest of the file, not the file again.
	it("serves the range when If-Range has the ETag of the file", async () => {
		const first = await call(`/download/1.2.0/${NAME}`);
		await first.arrayBuffer();
		const etag = first.headers.get("ETag") as string;
		const response = await call(`/download/1.2.0/${NAME}`, { headers: { Range: "bytes=10-", "If-Range": etag } });
		expect(response.status).toBe(206);
		expect(response.headers.get("Content-Range")).toBe("bytes 10-19/20");
		expect(await bytesOf(response)).toBe("abcdefghij");
	});

	it("answers 304 when the ETag matches, and the file when it does not", async () => {
		const first = await call(`/download/1.2.0/${NAME}`);
		await first.arrayBuffer();
		const etag = first.headers.get("ETag") as string;
		const same = await call(`/download/1.2.0/${NAME}`, { headers: { "If-None-Match": etag } });
		expect(same.status).toBe(304);
		expect(same.headers.get("ETag")).toBe(etag);
		const other = await call(`/download/1.2.0/${NAME}`, { headers: { "If-None-Match": '"other"' } });
		expect(other.status).toBe(200);
		await other.arrayBuffer();
		const head = await call(`/download/1.2.0/${NAME}`, { method: "HEAD", headers: { "If-None-Match": `W/${etag}` } });
		expect(head.status).toBe(304);
	});

	it("serves the extras of a release and the signature of an update file", async () => {
		const sums = await call("/download/1.2.0/SHA256SUMS");
		expect(sums.status).toBe(200);
		expect(sums.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
		expect(await sums.text()).toContain(NAME);
		const sig = await call(`/download/1.2.0/${NAME}.sig`);
		expect(await sig.text()).toBe("c2ln");
	});

	it("answers 404 for an object that the manifest does not list, and for a withdrawn release", async () => {
		for (const path of [
			"/download/1.2.0/unlisted.deb",
			// The rpm has no sig in the manifest, so its .sig is not served, also when the bucket holds one.
			"/download/1.2.0/Asterra_1.2.0_linux_x86_64.rpm.sig",
			"/download/1.1.0/Asterra_1.1.0_linux_x86_64.deb",
			"/download/9.9.9/SHA256SUMS",
			"/download/1.2.0/..%2F1.1.0%2FAsterra_1.1.0_linux_x86_64.deb",
			"/download/1.2.0/x/y",
		]) {
			const response = await call(path);
			expect(response.status, path).toBe(404);
			await response.arrayBuffer();
		}
	});

	it("refuses a listed file whose SHA-256 or size does not agree with the manifest", async () => {
		for (const name of ["Asterra_1.2.0_linux_x86_64.rpm", "Asterra_1.2.0_windows_x86_64.exe"]) {
			const get = await call(`/download/1.2.0/${name}`);
			expect(get.status, name).toBe(500);
			expect(await bytesOf(get)).toContain("does not agree");
			const head = await call(`/download/1.2.0/${name}`, { method: "HEAD" });
			expect(head.status, name).toBe(500);
		}
	});

	it("answers 405 to a method that is not GET or HEAD", async () => {
		const response = await call(`/download/1.2.0/${NAME}`, { method: "POST" });
		expect(response.status).toBe(405);
		expect(response.headers.get("Allow")).toBe("GET, HEAD");
	});

	it("leaves the page /download and other paths to the Next app", async () => {
		for (const path of ["/download", "/download/", "/downloads/1.2.0/x", "/"]) {
			expect(await handleDownload(new Request(`https://dev.asterra.org${path}`), testEnv, manifest)).toBeNull();
		}
	});
});

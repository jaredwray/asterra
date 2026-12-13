// The file route: GET or HEAD /download/<version>/<file>. It serves a file of a live release from the private R2
// bucket. The manifest is the allowlist: an object that is in the bucket but not in the manifest gets 404. The
// objects are immutable, so a browser and the Cloudflare cache can keep them for a year.

import { contentTypeOf, type DownloadFile, findRelease, type Manifest, RELEASE_EXTRAS } from "./manifest.ts";

/** The R2 key of a file of a release. */
export function objectKey(version: string, name: string): string {
	return `client/${version}/${name}`;
}

const IMMUTABLE = "public, max-age=31536000, immutable";

/** A byte range of a file, or "unsatisfiable". */
type ByteRange = { offset: number; length: number } | "unsatisfiable";

/**
 * Parses one `bytes=` range against the size of the file. It returns null when the server must ignore the
 * header (no header, a different unit, more than one range, or bad syntax). Then the answer is the whole file.
 */
export function parseRange(header: string | null, size: number): ByteRange | null {
	if (header === null) return null;
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match) return null;
	const [, startText, endText] = match as unknown as [string, string, string];
	if (startText === "" && endText === "") return null;
	if (startText === "") {
		const suffix = Number(endText);
		if (suffix === 0) return "unsatisfiable";
		const length = Math.min(suffix, size);
		return { offset: size - length, length };
	}
	const start = Number(startText);
	if (start >= size) return "unsatisfiable";
	const end = endText === "" ? size - 1 : Math.min(Number(endText), size - 1);
	if (end < start) return null;
	return { offset: start, length: end - start + 1 };
}

/** The file of the manifest for a name, the extras of a release, or the `.sig` of an update file. */
function lookup(manifest: Manifest, version: string, name: string): { listed: DownloadFile | null; allowed: boolean } {
	const release = findRelease(manifest, version);
	if (!release) return { listed: null, allowed: false };
	const listed = release.files.find((file) => file.name === name) ?? null;
	if (listed) return { listed, allowed: true };
	if (RELEASE_EXTRAS.includes(name)) return { listed: null, allowed: true };
	const signed = name.endsWith(".sig") ? release.files.find((file) => `${file.name}.sig` === name) : undefined;
	return { listed: null, allowed: signed?.sig !== undefined };
}

/** If-None-Match uses the weak comparison (RFC 9110, 13.1.2): `*`, or a tag of the list with or without `W/`. */
function noneMatch(header: string | null, etag: string): boolean {
	if (header === null) return false;
	if (header.trim() === "*") return true;
	return header.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag);
}

function notFound(): Response {
	return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

function hex(digest: ArrayBuffer): string {
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The object does not agree with the manifest. The route compares three values that R2 holds for the object.
 * It reads no bytes for this check:
 * - The size.
 * - The MD5. R2 records it for each object that one PUT uploaded. `wrangler r2 object put` of the release
 *   workflow uploads with one PUT. An object with no MD5 (a multipart upload) does not pass.
 * - The SHA-256, only when R2 recorded one. An upload records it only when the upload gives it, and the release
 *   workflow gives none. So in production the MD5 is the digest that this check compares.
 * The route refuses the file, so nobody gets bytes that the promote PR did not review. MD5 finds a wrong or
 * damaged object. It is not a defense against a person who can write to the bucket and makes a collision: for
 * that, a person compares SHA256SUMS, and the app verifies the update signature.
 */
function disagrees(object: R2Object, listed: DownloadFile | null): boolean {
	if (!listed) return false;
	if (object.size !== listed.size) return true;
	const { md5, sha256 } = object.checksums;
	if (!md5 || hex(md5) !== listed.md5) return true;
	return sha256 !== undefined && hex(sha256) !== listed.sha256;
}

function fileHeaders(object: R2Object, name: string): Headers {
	return new Headers({
		"Content-Type": contentTypeOf(name),
		"Content-Disposition": `attachment; filename="${name}"`,
		"Cache-Control": IMMUTABLE,
		"Accept-Ranges": "bytes",
		ETag: object.httpEtag,
		"Last-Modified": object.uploaded.toUTCString(),
	});
}

/** Answers a request to the file route. `version` and `name` are the decoded path segments. */
export async function handleFile(
	request: Request,
	bucket: R2Bucket,
	manifest: Manifest,
	version: string,
	name: string,
): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
	}
	const { listed, allowed } = lookup(manifest, version, name);
	if (!allowed) return notFound();
	const key = objectKey(version, name);

	if (request.method === "HEAD") {
		const object = await bucket.head(key);
		if (!object) return notFound();
		if (disagrees(object, listed)) return integrityError(key);
		const headers = fileHeaders(object, name);
		if (noneMatch(request.headers.get("If-None-Match"), object.httpEtag)) {
			return new Response(null, { status: 304, headers });
		}
		headers.set("Content-Length", String(object.size));
		return new Response(null, { status: 200, headers });
	}

	// The size of the manifest bounds the range, so a bad range gets 416 before any read. With If-Range, the range
	// applies only when the value is the strong ETag of the object (RFC 9110, 13.1.5). A date or a different ETag
	// gets the whole file.
	const ifRange = request.headers.get("If-Range");
	const ifNoneMatch = request.headers.get("If-None-Match");
	let head: R2Object | null | undefined;
	let rangeAllowed = listed !== null;
	if (listed && ifRange !== null) {
		head = await bucket.head(key);
		rangeAllowed = head !== null && !ifRange.startsWith("W/") && head.httpEtag === ifRange;
	}
	const range = listed && rangeAllowed ? parseRange(request.headers.get("Range"), listed.size) : null;
	if (range === "unsatisfiable") {
		// If-None-Match comes before Range (RFC 9110, 13.2.2): a tag that matches gets 304, not 416.
		if (ifNoneMatch !== null) {
			head ??= await bucket.head(key);
			if (!head) return notFound();
			if (disagrees(head, listed)) return integrityError(key);
			if (noneMatch(ifNoneMatch, head.httpEtag)) {
				return new Response(null, { status: 304, headers: fileHeaders(head, name) });
			}
		}
		return new Response(null, {
			status: 416,
			headers: { "Content-Range": `bytes */${listed?.size}`, "Cache-Control": "no-store" },
		});
	}
	const object = await bucket.get(key, {
		...(range ? { range } : {}),
		// Only If-None-Match: a 304 is the one answer without a body that this route gives.
		...(ifNoneMatch ? { onlyIf: new Headers({ "If-None-Match": ifNoneMatch }) } : {}),
	});
	if (!object) return notFound();
	if (disagrees(object, listed)) return integrityError(key);
	const headers = fileHeaders(object, name);
	if (!("body" in object)) return new Response(null, { status: 304, headers });
	if (range) {
		headers.set("Content-Range", `bytes ${range.offset}-${range.offset + range.length - 1}/${object.size}`);
		headers.set("Content-Length", String(range.length));
		return new Response(object.body, { status: 206, headers });
	}
	headers.set("Content-Length", String(object.size));
	return new Response(object.body, { status: 200, headers });
}

function integrityError(key: string): Response {
	console.error(`download: ${key} does not agree with downloads.json`);
	return new Response("This file does not agree with the release record.", {
		status: 500,
		headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
	});
}

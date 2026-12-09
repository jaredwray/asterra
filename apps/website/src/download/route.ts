// The entry of the download routes. worker.ts calls it before the Next app. It answers each path under
// `/download/` that has more than one segment. The page `/download` stays a Next page.

import manifestJson from "../../content/downloads.json";
import { commonHeaders } from "../lib/security-headers.ts";
import { type Manifest, parseManifest } from "./manifest.ts";
import { handleFile } from "./serve.ts";
import { handleUpdate } from "./update.ts";

export type DownloadEnv = { DOWNLOADS: R2Bucket; SITE_INDEXABLE?: string };

/** A download answer is a file or a small JSON body, never a page: it can run no script and be in no frame. */
const DOWNLOAD_CSP = "default-src 'none'; frame-ancestors 'none'; sandbox";

let bundled: Manifest | undefined;

/** The bundled content/downloads.json, parsed one time. */
export function bundledManifest(): Manifest {
	bundled ??= parseManifest(manifestJson);
	return bundled;
}

/** Answers a download path, or returns null for a path that is not one (the Next app answers it). */
export async function handleDownload(request: Request, env: DownloadEnv, manifest: Manifest): Promise<Response | null> {
	const { pathname } = new URL(request.url);
	if (!pathname.startsWith("/download/")) return null;
	const raw = pathname.slice("/download/".length).split("/");
	if (raw.length < 2) return null;
	let segments: string[];
	try {
		segments = raw.map((segment) => decodeURIComponent(segment));
	} catch {
		return withHeaders(new Response("Not found", { status: 404 }), env);
	}
	let response: Response;
	if (segments[0] === "update") {
		response = handleUpdate(request, manifest, segments.slice(1));
	} else if (segments.length === 2 && !segments.some((segment) => segment.includes("/") || segment.startsWith("."))) {
		response = await handleFile(request, env.DOWNLOADS, manifest, segments[0] as string, segments[1] as string);
	} else {
		response = new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
	}
	return withHeaders(response, env);
}

function withHeaders(response: Response, env: DownloadEnv): Response {
	const headers = new Headers(response.headers);
	for (const { key, value } of commonHeaders(env.SITE_INDEXABLE === "true")) headers.set(key, value);
	headers.set("Content-Security-Policy", DOWNLOAD_CSP);
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

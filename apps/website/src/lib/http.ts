// The small parts of the JSON APIs of the site (the newsletter and feedback): the answers, the size-limited read
// of a body, and the Origin check.

/** A JSON answer that no cache keeps. */
export function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
	});
}

/** An error answer: `{ error: code }`. */
export function errorResponse(code: string, status: number): Response {
	return json({ error: code }, status);
}

/** A POST from a page of another site gets 403. A request with no Origin header (not from a browser) passes. */
export function foreignOrigin(request: Request, siteUrl: string): boolean {
	const origin = request.headers.get("Origin");
	return origin !== null && origin !== new URL(siteUrl).origin;
}

/** The IP address of the client, as Cloudflare gives it. */
export function clientIp(request: Request): string {
	return request.headers.get("CF-Connecting-IP") ?? "unknown";
}

/**
 * Reads the body as text. It returns null when the body is larger than `maxBytes`. A declared Content-Length is
 * checked first. A body without one is counted while it streams, and the read stops at the limit. So a large
 * request never fills the memory of the Worker.
 */
export async function readBodyText(request: Request, maxBytes: number): Promise<string | null> {
	const declared = Number(request.headers.get("Content-Length") ?? Number.NaN);
	if (Number.isFinite(declared) && declared > maxBytes) return null;
	if (!request.body) return "";
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

/** Reads a JSON object of at most `maxBytes`. Returns null for a body that is too large or not an object. */
export async function readJsonObject(request: Request, maxBytes: number): Promise<Record<string, unknown> | null> {
	const text = await readBodyText(request, maxBytes);
	if (text === null) return null;
	try {
		const value: unknown = JSON.parse(text);
		return value !== null && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

// The security headers of the site. next.config.ts applies them to the Next routes, and
// scripts/lib/headers.ts writes them into public/_headers for the static assets (docs and changelog).

/** The Turnstile origin. The newsletter form loads the widget from it, but only when Turnstile is set up. */
export const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";

export type HeaderList = { key: string; value: string }[];

/**
 * The CSP of the Next routes. The App Router writes inline bootstrap scripts into each prerendered page, so
 * script-src has 'unsafe-inline'. A nonce needs dynamic rendering through proxy.ts, and OpenNext marks that
 * as experimental on Workers. The pages have no user content and no session. README.md records this choice.
 */
export const NEXT_CSP = [
	"default-src 'self'",
	`script-src 'self' 'unsafe-inline' ${TURNSTILE_ORIGIN}`,
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data:",
	"font-src 'self'",
	"connect-src 'self'",
	`frame-src ${TURNSTILE_ORIGIN}`,
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'self'",
	"frame-ancestors 'none'",
	"upgrade-insecure-requests",
].join("; ");

/** The CSP of the docula pages. Each inline script must have its SHA-256 hash in `scriptHashes`. */
export function staticCsp(scriptHashes: readonly string[]): string {
	const hashes = scriptHashes.map((hash) => `'sha256-${hash}'`).join(" ");
	return [
		"default-src 'self'",
		`script-src 'self'${hashes ? ` ${hashes}` : ""}`,
		"style-src 'self' 'unsafe-inline'",
		"img-src 'self' data:",
		"font-src 'self'",
		"connect-src 'self'",
		"object-src 'none'",
		"base-uri 'none'",
		"form-action 'self'",
		"frame-ancestors 'none'",
		"upgrade-insecure-requests",
	].join("; ");
}

/** The headers that each response gets, with no CSP. `indexable` is false on the development instance. */
export function commonHeaders(indexable: boolean): HeaderList {
	const headers: HeaderList = [
		{ key: "X-Content-Type-Options", value: "nosniff" },
		{ key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
		{ key: "X-Frame-Options", value: "DENY" },
		{ key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), browsing-topics=()" },
		{ key: "Strict-Transport-Security", value: "max-age=31536000" },
	];
	if (!indexable) headers.push({ key: "X-Robots-Tag", value: "noindex" });
	return headers;
}

/** True only when the build sets SITE_INDEXABLE to "true". The development instance is never indexed. */
export function isIndexable(env: Record<string, string | undefined> = process.env): boolean {
	return env.SITE_INDEXABLE === "true";
}

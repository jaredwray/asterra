// docula config of the docs site (/docs/). scripts/lib/docs.ts copies this file into .docula/docs-site.
const siteUrl = process.env.SITE_URL ?? "http://localhost:8788";

export const options = {
	template: "modern",
	siteTitle: "Asterra documentation",
	siteDescription: "Self-host Asterra on Cloudflare, connect AI agents through MCP, and change the code.",
	siteUrl,
	homeUrl: "/",
	baseUrl: "/docs",
	docsPath: "",
	autoReadme: false,
	enableLlmsTxt: true,
	enableSearch: true,
	enableReleaseChangelog: false,
};

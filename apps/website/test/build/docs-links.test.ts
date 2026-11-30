import { describe, expect, it } from "vitest";
import type { DocEntry } from "../../docula/docs.manifest.ts";
import { rewriteLink, rewriteMarkdownLinks } from "../../scripts/lib/docs.ts";

const MANIFEST: DocEntry[] = [
	{ source: "apps/website/content/docs/index.md", slug: "index", title: "", navTitle: "", description: "", order: 1 },
	{ source: "docs/self-hosting.md", slug: "self-hosting", title: "", navTitle: "", description: "", order: 2 },
	{ source: "docs/agents.md", slug: "agents", title: "", navTitle: "", description: "", order: 3 },
];
const FILES = new Set([
	"docs/self-hosting.md",
	"docs/agents.md",
	"CLAUDE.md",
	"tools/cli/README.md",
	"docs/screenshots/hero.png",
	"tools/seed",
]);
const options = { manifest: MANIFEST, exists: (path: string) => FILES.has(path) };

describe("rewriteLink", () => {
	it.each([
		["agents.md", "/docs/agents/"],
		["agents.md#calendar", "/docs/agents/#calendar"],
		["./self-hosting.md#workflow-rules", "/docs/self-hosting/#workflow-rules"],
		["../CLAUDE.md", "https://github.com/jaredwray/soldock/blob/main/CLAUDE.md"],
		["../tools/cli/README.md#install", "https://github.com/jaredwray/soldock/blob/main/tools/cli/README.md#install"],
		["../tools/seed", "https://github.com/jaredwray/soldock/tree/main/tools/seed"],
		["screenshots/hero.png", "/docs/assets/docs-screenshots-hero.png"],
		["#local", "#local"],
		["/changelog/", "/changelog/"],
		["https://developers.cloudflare.com/", "https://developers.cloudflare.com/"],
		["mailto:security@example.com", "mailto:security@example.com"],
	])("rewrites %j in docs/agents.md to %j", (href, expected) => {
		expect(rewriteLink(href, "docs/agents.md", options).href).toBe(expected);
	});

	it("throws for a file that does not exist, so the site never publishes a dead link", () => {
		expect(() => rewriteLink("missing.md", "docs/agents.md", options)).toThrow(/does not exist/);
	});

	it("throws for a path that leaves the repository", () => {
		expect(() => rewriteLink("../../outside.md", "docs/agents.md", options)).toThrow(/leaves the repository/);
	});
});

describe("rewriteMarkdownLinks", () => {
	it("rewrites inline links, pictures and reference definitions, and leaves code alone", () => {
		const markdown = [
			'See [agents](agents.md) and ![a picture](pic.png "title").',
			'In code: `[x](image:img_1 "caption")` stays.',
			"[ref]: agents.md#tools",
			"```md",
			"[inside a fence](agents.md)",
			"```",
			"After the fence: [again](agents.md).",
		].join("\n");
		const out = rewriteMarkdownLinks(markdown, (href) => `<${href}>`);
		expect(out.split("\n")).toEqual([
			'See [agents](<agents.md>) and ![a picture](<pic.png> "title").',
			'In code: `[x](image:img_1 "caption")` stays.',
			"[ref]: <agents.md#tools>",
			"```md",
			"[inside a fence](agents.md)",
			"```",
			"After the fence: [again](<agents.md>).",
		]);
	});
});

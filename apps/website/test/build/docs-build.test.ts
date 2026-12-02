import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DOCS } from "../../docula/docs.manifest.ts";
import { prepareChangelog } from "../../scripts/lib/changelog.ts";
import { prepareDocs } from "../../scripts/lib/docs.ts";
import { runDocula } from "../../scripts/lib/docula.ts";

// Builds the real docs and changelog with docula into a temporary folder, as the site build does.
let root: string;
let publicDir: string;

beforeAll(async () => {
	root = await mkdtemp(path.join(tmpdir(), "asterra-website-"));
	publicDir = path.join(root, "public");
	await runDocula(await prepareDocs(path.join(root, "docs-site")), path.join(publicDir, "docs"));
	await runDocula(await prepareChangelog(path.join(root, "changelog-site")), path.join(publicDir, "changelog"));
}, 60_000);

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

async function htmlPages(): Promise<Map<string, string>> {
	const pages = new Map<string, string>();
	const entries = await readdir(publicDir, { withFileTypes: true, recursive: true });
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".html")) continue;
		const file = path.join(entry.parentPath, entry.name);
		// The URL path of the page: public/docs/agents/index.html is /docs/agents/.
		const url = `/${path.relative(publicDir, file).split(path.sep).join("/")}`.replace(/index\.html$/, "");
		pages.set(url, await readFile(file, "utf8"));
	}
	return pages;
}

function links(html: string): string[] {
	return [...html.matchAll(/\s(?:href|src)="([^"]+)"/g)].map((match) => match[1] ?? "");
}

describe("the docula output", () => {
	it("has a page for each doc of the manifest and a changelog index", async () => {
		const pages = await htmlPages();
		for (const entry of DOCS) {
			expect(pages.has(entry.slug === "index" ? "/docs/" : `/docs/${entry.slug}/`)).toBe(true);
		}
		expect(pages.has("/changelog/")).toBe(true);
	});

	it("keeps each site-root link under /docs/ or /changelog/, on the home page, or on a Next page", async () => {
		// The Next pages that the docula header and the changelog can link to.
		const nextPages = new Set(["/feedback"]);
		const outside: string[] = [];
		for (const [url, html] of await htmlPages()) {
			for (const href of links(html)) {
				if (!href.startsWith("/") || href.startsWith("//")) continue;
				if (/^\/(docs|changelog)(\/|$)/.test(href) || href === "/" || href.startsWith("/#")) continue;
				if (nextPages.has(href)) continue;
				outside.push(`${url} -> ${href}`);
			}
		}
		expect(outside).toEqual([]);
	});

	it("points each internal link with a fragment at an id that exists in the target page", async () => {
		const pages = await htmlPages();
		const broken: string[] = [];
		let checked = 0;
		for (const [url, html] of pages) {
			for (const href of links(html)) {
				const match = /^(\/(?:docs|changelog)\/[^#]*)#(.+)$/.exec(href);
				if (!match) continue;
				checked++;
				const target = pages.get(match[1] ?? "");
				const id = decodeURIComponent(match[2] ?? "");
				if (!target?.includes(`id="${id}"`)) broken.push(`${url} -> ${href}`);
			}
		}
		expect(broken).toEqual([]);
		// The docs link to sections of each other (agents.md#calendar), so the check is never empty.
		expect(checked).toBeGreaterThan(10);
	});
});

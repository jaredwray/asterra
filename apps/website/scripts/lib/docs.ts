import { existsSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DOCS, type DocEntry } from "../../docula/docs.manifest.ts";
import { APP_DIR, REPO_DIR, STAGING_DIR } from "./paths.ts";

const GITHUB = "https://github.com/jaredwray/soldock";
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".avif"]);

/** The URL of a doc of the manifest on the docs site. */
export function docUrl(entry: DocEntry): string {
	return entry.slug === "index" ? "/docs/" : `/docs/${entry.slug}/`;
}

export type RewriteResult = { href: string; asset?: { from: string; name: string } };

/**
 * Rewrites one link of a doc for the docs site. `fromSource` is the path of the doc, relative to the root of
 * the repository.
 * - A fragment, a path from the site root ("/changelog/"), an absolute URL or a mailto link stays as it is.
 * - A link to a doc of the manifest goes to its page on the docs site, with the same fragment.
 * - A relative image is copied to /docs/assets/.
 * - A link to another file of the repository goes to that file on GitHub.
 * - A link that leaves the repository, or names a file that does not exist, throws.
 */
export function rewriteLink(
	href: string,
	fromSource: string,
	options: { manifest?: readonly DocEntry[]; exists?: (repoPath: string) => boolean } = {},
): RewriteResult {
	const manifest = options.manifest ?? DOCS;
	const exists = options.exists ?? ((repoPath: string) => existsSync(path.join(REPO_DIR, repoPath)));
	if (href.startsWith("#") || href.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(href)) return { href };

	const hashAt = href.indexOf("#");
	const target = hashAt === -1 ? href : href.slice(0, hashAt);
	const fragment = hashAt === -1 ? "" : href.slice(hashAt);
	const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(fromSource), decodeURI(target)));
	if (resolved.startsWith("..") || path.posix.isAbsolute(resolved)) {
		throw new Error(`${fromSource}: the link "${href}" leaves the repository.`);
	}
	if (!exists(resolved)) throw new Error(`${fromSource}: the link "${href}" names ${resolved}, which does not exist.`);

	const doc = manifest.find((entry) => entry.source === resolved);
	if (doc) return { href: `${docUrl(doc)}${fragment}` };

	if (IMAGE_EXTENSIONS.has(path.posix.extname(resolved).toLowerCase())) {
		const name = resolved.replaceAll("/", "-");
		return { href: `/docs/assets/${name}`, asset: { from: resolved, name } };
	}
	const kind = resolved.endsWith("/") || !path.posix.extname(resolved) ? "tree" : "blob";
	return { href: `${GITHUB}/${kind}/main/${resolved}${fragment}` };
}

/**
 * Applies `rewrite` to each link target of a Markdown text: inline links and pictures, and reference
 * definitions. Links in fenced code blocks and in inline code stay as they are.
 */
export function rewriteMarkdownLinks(markdown: string, rewrite: (href: string) => string): string {
	let fence: string | undefined;
	return markdown
		.split("\n")
		.map((line) => {
			const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
			if (fenceMatch?.[1]) {
				const marker = fenceMatch[1];
				if (fence === undefined) fence = marker;
				else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
				return line;
			}
			if (fence !== undefined) return line;
			const definition = /^(\s{0,3}\[[^\]]+\]:\s*)(\S+)(.*)$/.exec(line);
			if (definition) return `${definition[1]}${rewrite(definition[2] ?? "")}${definition[3]}`;
			// Split off inline code spans. Even parts are text, odd parts are code.
			return line
				.split(/(`+[^`]*`+)/)
				.map((part, index) =>
					index % 2 === 1
						? part
						: part.replace(
								/(\]\()(<[^>]+>|[^)\s]+)((?:\s+"[^"]*")?\))/g,
								(_all, open: string, target: string, close: string) => {
									const bare = target.startsWith("<") ? target.slice(1, -1) : target;
									return `${open}${rewrite(bare)}${close}`;
								},
							),
				)
				.join("");
		})
		.join("\n");
}

/** Front matter for docula. JSON strings are valid YAML strings. */
function frontMatter(entry: DocEntry): string {
	return [
		"---",
		`title: ${JSON.stringify(entry.title)}`,
		`navTitle: ${JSON.stringify(entry.navTitle)}`,
		`description: ${JSON.stringify(entry.description)}`,
		`order: ${entry.order}`,
		"---",
		"",
	].join("\n");
}

/** The docula theme files that both sites share. */
export async function copyTheme(siteDir: string): Promise<void> {
	const theme = path.join(APP_DIR, "docula");
	await copyFile(path.join(theme, "variables.css"), path.join(siteDir, "variables.css"));
	await copyFile(path.join(theme, "logo.svg"), path.join(siteDir, "logo.svg"));
	await copyFile(path.join(theme, "favicon.svg"), path.join(siteDir, "favicon.svg"));
	const includes = path.join(siteDir, "templates/modern/includes");
	await mkdir(includes, { recursive: true });
	for (const name of ["header-bar.hbs", "footer.hbs"]) {
		await copyFile(path.join(theme, "templates/modern/includes", name), path.join(includes, name));
	}
}

/** Builds the docula site of the docs in `siteDir` (default .docula/docs-site) from the manifest. */
export async function prepareDocs(siteDir = path.join(STAGING_DIR, "docs-site")): Promise<string> {
	await rm(siteDir, { recursive: true, force: true });
	const docsDir = path.join(siteDir, "docs");
	await mkdir(path.join(docsDir, "assets"), { recursive: true });
	for (const entry of DOCS) {
		const markdown = await readFile(path.join(REPO_DIR, entry.source), "utf8");
		const assets: { from: string; name: string }[] = [];
		const body = rewriteMarkdownLinks(markdown, (href) => {
			const result = rewriteLink(href, entry.source);
			if (result.asset) assets.push(result.asset);
			return result.href;
		});
		for (const asset of assets) {
			const from = path.join(REPO_DIR, asset.from);
			if (statSync(from).isFile()) await copyFile(from, path.join(docsDir, "assets", asset.name));
		}
		await writeFile(path.join(docsDir, `${entry.slug}.md`), frontMatter(entry) + body);
	}
	await copyTheme(siteDir);
	await copyFile(path.join(APP_DIR, "docula/docs.config.mjs"), path.join(siteDir, "docula.config.mjs"));
	return siteDir;
}

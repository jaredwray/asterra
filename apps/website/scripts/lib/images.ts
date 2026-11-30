import { mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { IMAGE_WIDTHS, SCREENSHOTS } from "../../src/lib/media.ts";
import { PUBLIC_DIR, REPO_DIR } from "./paths.ts";

/** True when `target` exists and is newer than `source`. AVIF encoding is slow, so the build skips such files. */
async function isFresh(source: string, target: string): Promise<boolean> {
	try {
		return (await stat(target)).mtimeMs >= (await stat(source)).mtimeMs;
	} catch {
		return false;
	}
}

/**
 * Writes public/img/<name>-<width>.avif and .webp for each screenshot, and public/og.png (1200x630) from
 * the banner. A width larger than the source is not written: the largest variant then has the source width,
 * under the name of the largest listed width.
 */
export async function buildImages(options: { sourceDir?: string; outDir?: string } = {}): Promise<string[]> {
	const sourceDir = options.sourceDir ?? path.join(REPO_DIR, "docs/screenshots");
	const outDir = options.outDir ?? path.join(PUBLIC_DIR, "img");
	await mkdir(outDir, { recursive: true });
	const available = new Set(await readdir(sourceDir));
	const written: string[] = [];
	for (const name of SCREENSHOTS) {
		const file = `${name}.png`;
		if (!available.has(file)) throw new Error(`build-content: docs/screenshots/${file} does not exist.`);
		const sourcePath = path.join(sourceDir, file);
		const largest = path.join(outDir, `${name}-${IMAGE_WIDTHS.at(-1)}.avif`);
		if (await isFresh(sourcePath, largest)) {
			for (const width of IMAGE_WIDTHS)
				written.push(path.join(outDir, `${name}-${width}.avif`), path.join(outDir, `${name}-${width}.webp`));
			continue;
		}
		const source = sharp(sourcePath);
		const { width: sourceWidth = 0 } = await source.metadata();
		for (const width of IMAGE_WIDTHS) {
			const resized = source.clone().resize({ width: Math.min(width, sourceWidth), withoutEnlargement: true });
			const base = path.join(outDir, `${name}-${width}`);
			await resized.clone().webp({ quality: 80 }).toFile(`${base}.webp`);
			// Write the AVIF file last: isFresh() reads the largest AVIF file to know that a set is complete.
			await resized.clone().avif({ quality: 55, effort: 4 }).toFile(`${base}.avif`);
			written.push(`${base}.avif`, `${base}.webp`);
		}
	}
	const og = path.join(outDir, "..", "og.png");
	await sharp(path.join(sourceDir, "banner.png")).resize({ width: 1200, height: 630, fit: "cover" }).png().toFile(og);
	written.push(og);
	return written;
}

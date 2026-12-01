// The picture variants. scripts/lib/images.ts writes them, and src/components/ScreenshotFrame.tsx reads them.

/** The widths of each picture variant: public/img/<name>-<width>.avif and .webp. */
export const IMAGE_WIDTHS = [640, 960, 1440, 2400] as const;

/** The screenshots that the home page shows. They stay in docs/screenshots, where the root README uses them. */
export const SCREENSHOTS = [
	"hero",
	"dark",
	"chat",
	"drive",
	"docs",
	"sheets",
	"calendar",
	"meet",
	"members",
	"phones",
] as const;

export type ScreenshotName = (typeof SCREENSHOTS)[number];

/** The size of each source picture, so that each frame reserves its space before the picture loads. */
export const SCREENSHOT_SIZE: Record<ScreenshotName, { width: number; height: number }> = {
	hero: { width: 2400, height: 1500 },
	dark: { width: 2400, height: 1500 },
	chat: { width: 2400, height: 1500 },
	drive: { width: 2400, height: 1500 },
	docs: { width: 2400, height: 1500 },
	sheets: { width: 2400, height: 1500 },
	calendar: { width: 2400, height: 1500 },
	meet: { width: 2400, height: 1500 },
	members: { width: 2400, height: 1500 },
	phones: { width: 2592, height: 1428 },
};

export function srcSet(name: ScreenshotName, format: "avif" | "webp"): string {
	return IMAGE_WIDTHS.map((width) => `/img/${name}-${width}.${format} ${width}w`).join(", ");
}

import { SCREENSHOT_SIZE, type ScreenshotName, srcSet } from "../lib/media.ts";
import styles from "./ScreenshotFrame.module.css";

export type ScreenshotFrameProps = {
	name: ScreenshotName;
	alt: string;
	/** The `sizes` attribute: how wide the frame is in the layout. */
	sizes: string;
	/** Load this picture first: the largest picture of the first view. */
	priority?: boolean;
	className?: string | undefined;
};

/**
 * A real screenshot of the app in a quiet frame. The frame reserves the size of the picture, so the layout does
 * not move when it loads. A recorded loop of the app can replace the picture later, in the same frame.
 */
export function ScreenshotFrame({ name, alt, sizes, priority = false, className }: ScreenshotFrameProps) {
	const { width, height } = SCREENSHOT_SIZE[name];
	return (
		<div
			className={[styles.frame, className].filter(Boolean).join(" ")}
			style={{ aspectRatio: `${width} / ${height}` }}
		>
			<picture>
				<source type="image/avif" srcSet={srcSet(name, "avif")} sizes={sizes} />
				<source type="image/webp" srcSet={srcSet(name, "webp")} sizes={sizes} />
				<img
					className={styles.image}
					src={`/img/${name}-960.webp`}
					alt={alt}
					width={width}
					height={height}
					loading={priority ? "eager" : "lazy"}
					decoding={priority ? "sync" : "async"}
					fetchPriority={priority ? "high" : "auto"}
				/>
			</picture>
		</div>
	);
}

import { useId } from "react";
import styles from "./Logo.module.css";

/** The path of the Asterra mark, from docs/brand/asterra-modern-for-light.svg. */
export const MARK_PATH =
	"M18.62 224.78L106.72 39.96C112.13 28.62 128.12 28.21 134.1 39.27L178.27 121.02C169.78 122.46 161.29 124.43 152.8 126.95L121.17 68.37L64.15 188.19C116.82 149.85 169.49 130.74 222.16 129.4C168.42 140.83 114.69 173.35 60.96 224.78Z M100.94 207.65C133.54 176.96 166.13 163.59 198.72 155L237.04 224.78L208.22 224.78L181.53 176.23C154.67 180.16 127.81 191.05 100.94 207.65Z";

type LogoProps = {
	size: number;
	/** The sheen of the brand: a band of light that crosses the mark. It moves only when the reader allows motion. */
	animated?: boolean;
	/** The accessible name. Without it, the mark is decorative. */
	title?: string;
	className?: string | undefined;
};

/** The Asterra mark in the current text color. */
export function Logo({ size, animated = false, title, className }: LogoProps) {
	const id = useId();
	const clipId = `${id}-clip`;
	const bandId = `${id}-band`;
	return (
		<svg
			className={[styles.logo, className].filter(Boolean).join(" ")}
			width={size}
			height={size}
			viewBox="0 0 256 256"
			focusable="false"
			role="img"
			aria-hidden={title ? undefined : true}
		>
			<title>{title ?? "Asterra"}</title>
			{animated ? (
				<>
					<defs>
						<clipPath id={clipId}>
							<path d={MARK_PATH} />
						</clipPath>
						<linearGradient id={bandId}>
							<stop offset="0" stopColor="var(--sheen)" stopOpacity="0" />
							<stop offset=".46" stopColor="var(--sheen)" stopOpacity=".18" />
							<stop offset=".59" stopColor="var(--sheen)" stopOpacity=".6" />
							<stop offset=".64" stopColor="var(--sheen)" />
							<stop offset=".68" stopColor="var(--sheen)" />
							<stop offset=".73" stopColor="var(--sheen)" stopOpacity=".68" />
							<stop offset=".81" stopColor="var(--sheen)" stopOpacity=".16" />
							<stop offset="1" stopColor="var(--sheen)" stopOpacity="0" />
						</linearGradient>
					</defs>
					<g clipPath={`url(#${clipId})`}>
						<rect width="256" height="256" fill="currentColor" />
						<g className={styles.sweep}>
							<rect width="118" height="256" transform="skewX(-16)" fill={`url(#${bandId})`} />
						</g>
					</g>
				</>
			) : (
				<path d={MARK_PATH} fill="currentColor" />
			)}
		</svg>
	);
}

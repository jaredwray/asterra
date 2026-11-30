import type { ReactNode } from "react";
import styles from "./FeatureRow.module.css";

type FeatureRowProps = {
	id?: string;
	eyebrow: string;
	title: string;
	text: string;
	bullets: readonly string[];
	note?: string;
	media: ReactNode;
	/** Put the picture at the left. */
	flip?: boolean;
};

/** One product: the text at one side and its screenshot at the other. Below 900 px, the text is above. */
export function FeatureRow({ id, eyebrow, title, text, bullets, note, media, flip = false }: FeatureRowProps) {
	const headingId = id ? `feature-${id}` : undefined;
	return (
		<article className={[styles.row, flip ? styles.flip : ""].join(" ")} aria-labelledby={headingId} data-reveal>
			<div className={styles.copy}>
				<p className="eyebrow">{eyebrow}</p>
				<h3 id={headingId} className="h3">
					{title}
				</h3>
				<p className={styles.text}>{text}</p>
				<ul className={styles.bullets}>
					{bullets.map((bullet) => (
						<li key={bullet}>{bullet}</li>
					))}
				</ul>
				{note ? <p className={`small muted ${styles.note}`}>{note}</p> : null}
			</div>
			<div className={styles.media}>{media}</div>
		</article>
	);
}

import type { ReactNode } from "react";
import styles from "./Section.module.css";

type SectionProps = {
	id?: string;
	tone?: "background" | "canvas" | "inverse";
	eyebrow?: string;
	title: string;
	lead?: ReactNode;
	align?: "start" | "center";
	children?: ReactNode;
	className?: string | undefined;
};

/** One band of the home page, with an optional eyebrow, a heading and a lead. */
export function Section({
	id,
	tone = "background",
	eyebrow,
	title,
	lead,
	align = "start",
	children,
	className,
}: SectionProps) {
	const headingId = id ? `${id}-title` : undefined;
	return (
		<section
			id={id}
			aria-labelledby={headingId}
			className={[styles.section, styles[tone], className].filter(Boolean).join(" ")}
		>
			<div className="container">
				<header className={[styles.header, align === "center" ? styles.center : ""].join(" ")} data-reveal>
					{eyebrow ? <p className="eyebrow">{eyebrow}</p> : null}
					<h2 id={headingId} className="h2">
						{title}
					</h2>
					{lead ? <div className={`lead ${styles.lead}`}>{lead}</div> : null}
				</header>
				{children}
			</div>
		</section>
	);
}

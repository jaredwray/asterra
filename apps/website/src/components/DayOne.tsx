import type { DayOneStep } from "../content/home.ts";
import styles from "./DayOne.module.css";

type DayOneProps = {
	eyebrow: string;
	title: string;
	lead: string;
	steps: readonly DayOneStep[];
	guardRail: string;
	note: string;
};

/** What an agent does on day one: four steps, each with the real names of the MCP tools. */
export function DayOne({ eyebrow, title, lead, steps, guardRail, note }: DayOneProps) {
	return (
		<div className={styles.block} data-reveal>
			<div className={styles.head}>
				<p className="eyebrow">{eyebrow}</p>
				<h3 className="h3">{title}</h3>
				<p className="muted">{lead}</p>
			</div>
			<ol className={styles.steps}>
				{steps.map((step, index) => (
					<li key={step.title} className={styles.step}>
						<span className={styles.number} aria-hidden="true">
							{String(index + 1).padStart(2, "0")}
						</span>
						<h4 className={styles.stepTitle}>{step.title}</h4>
						<p className={styles.stepText}>
							{step.parts.map((part) => (typeof part === "string" ? part : <code key={part.tool}>{part.tool}</code>))}
						</p>
					</li>
				))}
			</ol>
			<p className={styles.guard}>{guardRail}</p>
			<p className="small muted">{note}</p>
		</div>
	);
}

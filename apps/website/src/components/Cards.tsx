import type { Pillar } from "../content/home.ts";
import styles from "./Cards.module.css";
import { GlobeIcon, GroupIcon, LockIcon, SparksIcon, VideoCameraIcon } from "./icons.tsx";

const PILLAR_ICONS = { lock: LockIcon, sparks: SparksIcon, globe: GlobeIcon, group: GroupIcon } as const;

export function PillarGrid({ pillars }: { pillars: readonly Pillar[] }) {
	return (
		<ul className={styles.pillars}>
			{pillars.map((pillar) => {
				const Icon = PILLAR_ICONS[pillar.icon];
				return (
					<li key={pillar.title} className={styles.pillar} data-reveal>
						<span className={styles.icon}>
							<Icon size={22} />
						</span>
						<h3 className={styles.pillarTitle}>{pillar.title}</h3>
						<p className="muted">{pillar.text}</p>
					</li>
				);
			})}
		</ul>
	);
}

/** A product that has no screenshot yet: text only. It never shows a fake picture. */
export function TextFeatureCard(props: { eyebrow: string; title: string; text: string; bullets: readonly string[] }) {
	return (
		<article className={styles.textFeature} aria-labelledby="feature-meet" data-reveal>
			<span className={styles.icon}>
				<VideoCameraIcon size={22} />
			</span>
			<div className={styles.textFeatureCopy}>
				<p className="eyebrow">{props.eyebrow}</p>
				<h3 id="feature-meet" className="h3">
					{props.title}
				</h3>
				<p className="muted">{props.text}</p>
			</div>
			<ul className={styles.textFeatureList}>
				{props.bullets.map((bullet) => (
					<li key={bullet}>{bullet}</li>
				))}
			</ul>
		</article>
	);
}

export function PlannedGrid({ items }: { items: readonly string[] }) {
	return (
		<ul className={styles.planned}>
			{items.map((item) => (
				<li key={item} className={styles.plannedItem}>
					<span className={styles.badge}>Planned</span>
					<span className={styles.plannedTitle}>{item}</span>
				</li>
			))}
		</ul>
	);
}

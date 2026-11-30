import type { MemberKind, Pillar } from "../content/home.ts";
import styles from "./Cards.module.css";
import { AgentIcon, ArrowRightIcon, GlobeIcon, GroupIcon, LockIcon, ServiceIcon, VideoCameraIcon } from "./icons.tsx";

const PILLAR_ICONS = { lock: LockIcon, globe: GlobeIcon, group: GroupIcon } as const;
/** The icons of Admin › Members in the app: a person, an agent and a service account. */
const MEMBER_ICONS = { person: GroupIcon, agent: AgentIcon, service: ServiceIcon } as const;

type MemberTrioProps = {
	kinds: readonly MemberKind[];
	shared: { label: string; items: readonly string[]; rule: string };
};

/**
 * The three kinds of members in one frame. The columns show how each kind works. The row at the bottom shows
 * what all three have. It is a diagram of facts, not a picture of the app.
 */
export function MemberTrio({ kinds, shared }: MemberTrioProps) {
	return (
		<div className={styles.trio} data-reveal>
			<ul className={styles.trioKinds}>
				{kinds.map((kind) => {
					const Icon = MEMBER_ICONS[kind.icon];
					return (
						<li key={kind.title} className={styles.kind}>
							<div className={styles.kindHead}>
								<span className={styles.icon}>
									<Icon size={22} />
								</span>
								<h3 className={styles.kindTitle}>{kind.title}</h3>
							</div>
							<dl className={styles.through}>
								<dt>Works through</dt>
								<dd>{kind.through}</dd>
							</dl>
							<p className={styles.kindText}>{kind.text}</p>
							<ul className={styles.facts}>
								{kind.facts.map((fact) => (
									<li key={fact}>{fact}</li>
								))}
							</ul>
							<a className={`arrow-link ${styles.kindLink}`} href={kind.link.href}>
								<span>{kind.link.label}</span>
								<ArrowRightIcon />
							</a>
						</li>
					);
				})}
			</ul>
			<div className={styles.shared}>
				<p className={styles.sharedLabel}>{shared.label}</p>
				<ul className={styles.sharedItems}>
					{shared.items.map((item) => (
						<li key={item}>{item}</li>
					))}
				</ul>
				<p className={styles.sharedRule}>{shared.rule}</p>
			</div>
		</div>
	);
}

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

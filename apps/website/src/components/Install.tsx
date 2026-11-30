import type { INSTALL } from "../content/home.ts";
import { CodeCard } from "./CodeCard.tsx";
import styles from "./Install.module.css";
import { ArrowRightIcon } from "./icons.tsx";

type InstallProps = { content: typeof INSTALL };

function ArrowLink({ href, label }: { href: string; label: string }) {
	return (
		<a className="arrow-link" href={href}>
			<span>{label}</span>
			<ArrowRightIcon />
		</a>
	);
}

/**
 * The install section: the one command, what it needs, the steps that it runs, the commands of day two, and the
 * local way to try Asterra first. Each step is a step of the operator CLI (tools/cli/README.md).
 */
export function Install({ content }: InstallProps) {
	return (
		<>
			<div className={styles.grid}>
				<div className={styles.start} data-reveal>
					<CodeCard title="Terminal" code={content.command} copyLabel="Copy the command" />
					<p className="small muted">{content.note}</p>
					<div>
						<h3 className={styles.smallTitle}>{content.needsTitle}</h3>
						<ul className={styles.needs}>
							{content.needs.map((need) => (
								<li key={need}>{need}</li>
							))}
						</ul>
					</div>
					<ArrowLink href={content.link.href} label={content.link.label} />
				</div>
				<div data-reveal>
					<h3 className={styles.smallTitle}>{content.stepsTitle}</h3>
					<ol className={styles.steps}>
						{content.steps.map((step) => (
							<li key={step.title} className={styles.step}>
								<span className={styles.stepTitle}>{step.title}</span>
								<span className={styles.stepText}>{step.text}</span>
							</li>
						))}
					</ol>
				</div>
			</div>

			<div className={styles.dayTwo} data-reveal>
				<h3 className="h3">{content.dayTwoTitle}</h3>
				<ul className={styles.dayTwoGrid}>
					{content.dayTwo.map((item) => (
						<li key={item.command} className={styles.dayTwoCard}>
							<code>{item.command}</code>
							<p>{item.text}</p>
						</li>
					))}
				</ul>
			</div>

			<aside className={styles.local} aria-labelledby="install-local" data-reveal>
				<div className={styles.localCopy}>
					<h3 id="install-local" className="h3">
						{content.local.title}
					</h3>
					<p className="muted">{content.local.text}</p>
					<ArrowLink href={content.local.link.href} label={content.local.link.label} />
				</div>
				<CodeCard title="Terminal" code={content.local.code} copyLabel="Copy the commands" />
			</aside>
		</>
	);
}

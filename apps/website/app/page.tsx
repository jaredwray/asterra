import { LinkButton } from "../src/components/Button.tsx";
import { MemberTrio, PillarGrid, PlannedGrid, TextFeatureCard } from "../src/components/Cards.tsx";
import { CodeCard } from "../src/components/CodeCard.tsx";
import { CostEstimate, CostHeadline } from "../src/components/CostEstimate.tsx";
import { CostTable } from "../src/components/CostTable.tsx";
import { DayOne } from "../src/components/DayOne.tsx";
import { FeatureRow } from "../src/components/FeatureRow.tsx";
import { HowItRuns } from "../src/components/HowItRuns.tsx";
import { ArrowRightIcon, GitHubIcon } from "../src/components/icons.tsx";
import { Logo } from "../src/components/Logo.tsx";
import { MediaTabs } from "../src/components/MediaTabs.tsx";
import { NewsletterForm } from "../src/components/NewsletterForm.tsx";
import { Reveal } from "../src/components/Reveal.tsx";
import { ScreenshotFrame } from "../src/components/ScreenshotFrame.tsx";
import { Section } from "../src/components/Section.tsx";
import {
	COST,
	DAY_ONE,
	FEATURES,
	FEATURES_INTRO,
	GET_STARTED,
	HERO,
	HOW_IT_RUNS,
	MEET,
	MEMBERS,
	NEWSLETTER,
	OPEN_SOURCE,
	PHONES,
	SHOTS,
	STATUS,
	WHY,
} from "../src/content/home.ts";
import { GITHUB_URL, githubBlob, SITE_DESCRIPTION, SITE_URL } from "../src/lib/site.ts";
import styles from "./page.module.css";

const FULL_WIDTH = "(min-width: 1248px) 1200px, calc(100vw - 48px)";
const ROW_WIDTH = "(min-width: 1248px) 680px, (min-width: 900px) 56vw, calc(100vw - 40px)";

/** Structured data for search engines. It is data, not a script that runs. */
const JSON_LD = {
	"@context": "https://schema.org",
	"@type": "SoftwareApplication",
	name: "Asterra",
	description: SITE_DESCRIPTION,
	url: SITE_URL,
	applicationCategory: "BusinessApplication",
	operatingSystem: "Cloudflare Workers",
	license: "https://opensource.org/licenses/MIT",
	codeRepository: GITHUB_URL,
	offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
};

function ArrowLink({ href, children }: { href: string; children: string }) {
	return (
		<a className="arrow-link" href={href}>
			<span>{children}</span>
			<ArrowRightIcon />
		</a>
	);
}

export default function Home() {
	return (
		<>
			<script
				type="application/ld+json"
				// biome-ignore lint/security/noDangerouslySetInnerHtml: constant JSON with "<" escaped, not user content.
				dangerouslySetInnerHTML={{ __html: JSON.stringify(JSON_LD).replace(/</g, "\\u003c") }}
			/>
			<Reveal />

			{/* 1. Hero */}
			<section className={styles.hero} aria-labelledby="hero-title">
				<div className={`container ${styles.heroInner}`}>
					<Logo size={72} animated className={styles.heroMark} />
					<a className={styles.status} href="#status">
						<span className={styles.statusDot} aria-hidden="true" />
						{HERO.status}
					</a>
					<h1 id="hero-title" className={`display ${styles.heroTitle}`}>
						{HERO.title.map((line, index) => (
							<span key={line} className={styles.heroLine}>
								{/* A space between the lines, so assistive technology reads two sentences. */}
								{index > 0 ? " " : null}
								{line}
							</span>
						))}
					</h1>
					<p className={`lead ${styles.heroLead}`}>{HERO.lead}</p>
					<div className={styles.heroActions}>
						<LinkButton href={HERO.primary.href} size="lg">
							{HERO.primary.label}
						</LinkButton>
						<LinkButton href={GITHUB_URL} variant="secondary" size="lg" external>
							<GitHubIcon size={18} />
							{HERO.secondary.label}
						</LinkButton>
					</div>
					<p className={`small muted ${styles.costNote}`}>
						{HERO.note.text}{" "}
						<a className="text-link" href={HERO.note.link.href}>
							{HERO.note.link.label}
						</a>
					</p>
				</div>
				<div className={`container ${styles.tour}`}>
					<MediaTabs label="Product tour" items={HERO.tour} sizes={FULL_WIDTH} autoAdvanceMs={6000} priority />
					<p className={`small muted ${styles.caption}`}>{HERO.caption}</p>
				</div>
			</section>

			{/* 2. Members: people, agents and service accounts */}
			<Section
				id="agents"
				tone="inverse"
				eyebrow={MEMBERS.eyebrow}
				title={MEMBERS.title}
				lead={MEMBERS.lead}
				className={styles.agents}
			>
				<MemberTrio kinds={MEMBERS.kinds} shared={MEMBERS.shared} />
				<DayOne
					eyebrow={DAY_ONE.eyebrow}
					title={DAY_ONE.title}
					lead={DAY_ONE.lead}
					steps={DAY_ONE.steps}
					guardRail={DAY_ONE.guardRail}
					note={DAY_ONE.note}
				/>
				<div className={styles.connect}>
					<div className={styles.connectCopy} data-reveal>
						<h3 className="h3">{MEMBERS.connect.title}</h3>
						<p className="muted">{MEMBERS.connect.text}</p>
						<CodeCard title="Terminal" code={MEMBERS.connect.command} copyLabel="Copy the command" />
						<div className={styles.tools}>
							<h4 className={styles.toolsHeading}>{MEMBERS.connect.toolsHeading}</h4>
							<ul className={styles.toolList}>
								{MEMBERS.connect.tools.map((tool) => (
									<li key={tool}>
										<code>{tool}</code>
									</li>
								))}
							</ul>
						</div>
					</div>
					<figure className={styles.connectShot} data-reveal>
						<ScreenshotFrame name="members" alt={SHOTS.members.alt} sizes={ROW_WIDTH} />
						<figcaption className="small muted">{MEMBERS.connect.caption}</figcaption>
					</figure>
				</div>
			</Section>

			{/* 3. Why Asterra */}
			<Section id="why" eyebrow={WHY.eyebrow} title={WHY.title}>
				<PillarGrid pillars={WHY.pillars} />
			</Section>

			{/* 4. Features */}
			<Section id="features" tone="canvas" eyebrow={FEATURES_INTRO.eyebrow} title={FEATURES_INTRO.title}>
				{FEATURES.map((feature, index) => (
					<FeatureRow
						key={feature.id}
						id={feature.id}
						eyebrow={feature.eyebrow}
						title={feature.title}
						text={feature.text}
						bullets={feature.bullets}
						{...(feature.note ? { note: feature.note } : {})}
						flip={index % 2 === 1}
						media={
							<MediaTabs
								label={`${feature.eyebrow} screenshots`}
								items={feature.media}
								sizes={ROW_WIDTH}
								placement="bottom"
							/>
						}
					/>
				))}
				<TextFeatureCard eyebrow={MEET.eyebrow} title={MEET.title} text={MEET.text} bullets={MEET.bullets} />
				<div className={styles.phones} data-reveal>
					<div className={styles.phonesCopy}>
						<p className="eyebrow">{PHONES.eyebrow}</p>
						<h3 className="h3">{PHONES.title}</h3>
						<p className="muted">{PHONES.text}</p>
					</div>
					<ScreenshotFrame name="phones" alt={SHOTS.phones.alt} sizes={FULL_WIDTH} />
				</div>
			</Section>

			{/* 5. Cost */}
			<Section id="cost" eyebrow={COST.eyebrow} title={COST.title} lead={COST.text}>
				<CostHeadline />
				<CostTable title={COST.tableTitle} />
				<CostEstimate
					title={COST.estimateTitle}
					standardUserTitle={COST.standardUserTitle}
					includedLine={COST.includedLine}
				/>
				<p className={styles.costLink}>
					<ArrowLink href={`${GITHUB_URL}#what-it-costs`}>{COST.link.label}</ArrowLink>
				</p>
			</Section>

			{/* 6. How it runs */}
			<Section
				id="how-it-runs"
				tone="canvas"
				eyebrow={HOW_IT_RUNS.eyebrow}
				title={HOW_IT_RUNS.title}
				lead={HOW_IT_RUNS.lead}
			>
				<HowItRuns
					clients={HOW_IT_RUNS.clients}
					host={HOW_IT_RUNS.host}
					worker={HOW_IT_RUNS.worker}
					stores={HOW_IT_RUNS.stores}
					edges={HOW_IT_RUNS.edges}
					account={HOW_IT_RUNS.account}
				/>
			</Section>

			{/* 7. Get started */}
			<Section id="get-started" eyebrow={GET_STARTED.eyebrow} title={GET_STARTED.title}>
				<div className={styles.startGrid}>
					<article className={styles.startCard} aria-labelledby="start-local" data-reveal>
						<h3 id="start-local" className="h3">
							{GET_STARTED.local.title}
						</h3>
						<p className="muted">{GET_STARTED.local.text}</p>
						<CodeCard title="Terminal" code={GET_STARTED.local.code} copyLabel="Copy the commands" />
						<ArrowLink href={GET_STARTED.local.link.href}>{GET_STARTED.local.link.label}</ArrowLink>
					</article>
					<article className={styles.startCard} aria-labelledby="start-self-host" data-reveal>
						<h3 id="start-self-host" className="h3">
							{GET_STARTED.selfHost.title}
						</h3>
						<p className="muted">{GET_STARTED.selfHost.text}</p>
						<CodeCard title="Terminal" code={GET_STARTED.selfHost.code} copyLabel="Copy the command" />
						<p className="small muted">{GET_STARTED.selfHost.note}</p>
						<ol className={styles.steps}>
							{GET_STARTED.selfHost.steps.map((step) => (
								<li key={step}>{step}</li>
							))}
						</ol>
						<ArrowLink href={GET_STARTED.selfHost.link.href}>{GET_STARTED.selfHost.link.label}</ArrowLink>
					</article>
				</div>
			</Section>

			{/* 8. Status */}
			<Section id="status" tone="canvas" eyebrow={STATUS.eyebrow} title={STATUS.title} lead={STATUS.text}>
				<PlannedGrid items={STATUS.planned} />
			</Section>

			{/* 9. Open source */}
			<section className={styles.openSource} aria-labelledby="open-source-title">
				<div className={`container ${styles.openSourceInner}`} data-reveal>
					<div className={styles.openSourceCopy}>
						<h2 id="open-source-title" className="h2">
							{OPEN_SOURCE.title}
						</h2>
						<p className="lead">{OPEN_SOURCE.text}</p>
					</div>
					<div className={styles.openSourceActions}>
						<LinkButton href={GITHUB_URL} external>
							<GitHubIcon size={18} />
							See the source on GitHub
						</LinkButton>
						<LinkButton href={githubBlob("SECURITY.md")} variant="secondary" external>
							Read the security policy
						</LinkButton>
					</div>
					<p className={`small muted ${styles.credits}`}>{OPEN_SOURCE.credits}</p>
				</div>
			</section>

			{/* 10. Newsletter */}
			<section id="newsletter" className={styles.newsletter} aria-labelledby="newsletter-title">
				<div className={`container ${styles.newsletterInner}`}>
					<Logo size={40} />
					<h2 id="newsletter-title" className="h2">
						{NEWSLETTER.title}
					</h2>
					<p className="lead">{NEWSLETTER.text}</p>
					<NewsletterForm />
					<p className="small muted">{NEWSLETTER.smallPrint}</p>
				</div>
			</section>
		</>
	);
}

import Link from "next/link";
import { FOOTER_COLUMNS } from "../content/nav.ts";
import { Logo } from "./Logo.tsx";
import { NavLinkItem } from "./NavLinkItem.tsx";
import styles from "./SiteFooter.module.css";
import { ThemeControl } from "./ThemeControl.tsx";

export function SiteFooter() {
	return (
		<footer className={styles.footer}>
			<div className={`container ${styles.grid}`}>
				<div className={styles.about}>
					<Link href="/" className={styles.brand} aria-label="Asterra home">
						<Logo size={26} />
						<span>Asterra</span>
					</Link>
					<p className="small muted">The open-source workspace for people and AI agents. It runs only on Cloudflare.</p>
					<ThemeControl />
				</div>
				{FOOTER_COLUMNS.map((column) => (
					<nav key={column.title} className={styles.column} aria-label={column.title}>
						<h2 className={styles.columnTitle}>{column.title}</h2>
						<ul>
							{column.links.map((link) => (
								<li key={link.href}>
									<NavLinkItem link={link} className={styles.link} />
								</li>
							))}
						</ul>
					</nav>
				))}
			</div>
			<div className="container">
				<div className={styles.legal}>
					<p>MIT license. © Jared Wray.</p>
					<p>
						Google Workspace is a trademark of Google LLC. Asterra is not created by, affiliated with, or supported by
						Google LLC.
					</p>
					<p>
						Slack is a trademark of Slack Technologies, LLC. Asterra is not created by, affiliated with, or supported by
						Slack Technologies, LLC.
					</p>
					<p>
						Cloudflare, Workers, Durable Objects, D1 and R2 are trademarks of Cloudflare, Inc. Asterra is not created
						by, affiliated with, or supported by Cloudflare, Inc.
					</p>
					<p>This site uses no cookies and no trackers.</p>
				</div>
			</div>
		</footer>
	);
}

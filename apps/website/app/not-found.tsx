import type { Metadata } from "next";
import { LinkButton } from "../src/components/Button.tsx";
import { Logo } from "../src/components/Logo.tsx";
import styles from "./newsletter/page.module.css";

export const metadata: Metadata = { title: "Page not found", robots: { index: false, follow: false } };

export default function NotFound() {
	return (
		<section className={styles.page} aria-labelledby="not-found-title">
			<div className={`container ${styles.inner}`}>
				<Logo size={48} />
				<h1 id="not-found-title" className="h2">
					This page does not exist.
				</h1>
				<p className="lead">The address can be old, or it can have a typing error.</p>
				<div style={{ display: "flex", flexWrap: "wrap", gap: 12, justifyContent: "center" }}>
					<LinkButton href="/">Go to the home page</LinkButton>
					<LinkButton href="/docs/" variant="secondary">
						Docs
					</LinkButton>
					<LinkButton href="/changelog/" variant="secondary">
						Changelog
					</LinkButton>
				</div>
			</div>
		</section>
	);
}

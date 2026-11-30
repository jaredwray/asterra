import type { Metadata } from "next";
import { Logo } from "../../../src/components/Logo.tsx";
import { TokenAction } from "../../../src/components/TokenAction.tsx";
import styles from "../page.module.css";

export const metadata: Metadata = {
	title: "Stop the product updates",
	robots: { index: false, follow: false },
	alternates: { canonical: "/newsletter/unsubscribe" },
};

export default function UnsubscribePage() {
	return (
		<section className={styles.page} aria-labelledby="unsubscribe-title">
			<div className={`container ${styles.inner}`}>
				<Logo size={48} />
				<h1 id="unsubscribe-title" className="h2">
					Stop the product updates
				</h1>
				<TokenAction kind="unsubscribe" />
			</div>
		</section>
	);
}

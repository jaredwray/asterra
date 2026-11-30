import type { Metadata } from "next";
import { Logo } from "../../../src/components/Logo.tsx";
import { TokenAction } from "../../../src/components/TokenAction.tsx";
import styles from "../page.module.css";

export const metadata: Metadata = {
	title: "Confirm your address",
	robots: { index: false, follow: false },
	alternates: { canonical: "/newsletter/confirm" },
};

export default function ConfirmPage() {
	return (
		<section className={styles.page} aria-labelledby="confirm-title">
			<div className={`container ${styles.inner}`}>
				<Logo size={48} />
				<h1 id="confirm-title" className="h2">
					Confirm your address
				</h1>
				<TokenAction kind="confirm" />
			</div>
		</section>
	);
}

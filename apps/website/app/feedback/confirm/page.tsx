import type { Metadata } from "next";
import { FeedbackConfirm } from "../../../src/components/FeedbackConfirm.tsx";
import styles from "../page.module.css";

export const metadata: Metadata = {
	title: "Send your feedback for review",
	robots: { index: false, follow: false },
	alternates: { canonical: "/feedback/confirm" },
};

export default function FeedbackConfirmPage() {
	return (
		<section className={styles.page} aria-labelledby="feedback-confirm-title">
			<div className="container">
				<header className={styles.header}>
					<p className="eyebrow">Feedback</p>
					<h1 id="feedback-confirm-title" className="h2">
						Send your feedback for review
					</h1>
				</header>
				<FeedbackConfirm />
			</div>
		</section>
	);
}

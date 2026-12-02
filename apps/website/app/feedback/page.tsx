import type { Metadata } from "next";
import { FeedbackBoard } from "../../src/components/FeedbackBoard.tsx";
import styles from "./page.module.css";

export const metadata: Metadata = {
	title: "Feedback",
	description: "Bug reports and ideas from people who use Asterra. Vote them up or down.",
	alternates: { canonical: "/feedback" },
};

export default function FeedbackPage() {
	return (
		<section className={styles.page} aria-labelledby="feedback-title">
			<div className="container">
				<header className={styles.header}>
					<p className="eyebrow">Feedback</p>
					<h1 id="feedback-title" className="h2">
						Ideas and bugs from Asterra users
					</h1>
					<p className="lead">
						People send these posts with the Feedback button in Asterra. Each post passed a human check, and a
						maintainer approved it. Vote up what you want first, and vote down what you do not need.
					</p>
				</header>
				<FeedbackBoard />
			</div>
		</section>
	);
}

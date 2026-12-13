import type { Os } from "../download/manifest.ts";
import styles from "./DownloadView.module.css";

/**
 * The steps to open an unsigned preview build. Each step is plain text in a numbered list, with no alert role:
 * the reader reads it before the download, not as an interruption.
 */
export function UnsignedNotice({ oses }: { oses: Os[] }) {
	const vendors = [oses.includes("macos") ? "Apple" : null, oses.includes("windows") ? "Microsoft" : null]
		.filter(Boolean)
		.join(" or ");
	return (
		<section className={styles.notice} aria-labelledby="unsigned-title">
			<h3 id="unsigned-title" className={styles.noticeTitle}>
				<span className={styles.badge}>Unsigned preview</span> How to open this build
			</h3>
			<p>
				This build has no signature from {vendors}. Your computer cannot confirm that Asterra made it, so it shows a
				warning. Compare the SHA-256 below before you open the file.
			</p>
			{oses.includes("macos") ? (
				<>
					<h4 className={styles.noticeOs}>macOS</h4>
					<ol className={styles.noticeSteps}>
						<li>Open the .dmg file and move Asterra to Applications.</li>
						<li>Open Asterra one time. macOS shows a message. Close the message.</li>
						<li>
							Open System Settings › Privacy &amp; Security. Below the message about Asterra, click{" "}
							<strong>Open Anyway</strong>.
						</li>
						<li>Type your password. Asterra opens.</li>
					</ol>
					<p className="small">
						If macOS says that the app is damaged, run this command in Terminal, then open Asterra again:{" "}
						<code>xattr -dr com.apple.quarantine /Applications/Asterra.app</code>
					</p>
				</>
			) : null}
			{oses.includes("windows") ? (
				<>
					<h4 className={styles.noticeOs}>Windows</h4>
					<ol className={styles.noticeSteps}>
						<li>Open the .exe file. Windows shows the message “Windows protected your PC”.</li>
						<li>
							Click <strong>More info</strong>, then click <strong>Run anyway</strong>.
						</li>
					</ol>
					<p className="small">
						When Smart App Control is on, Windows can block the file and show no Run anyway button. Then you cannot
						install this build.
					</p>
				</>
			) : null}
		</section>
	);
}

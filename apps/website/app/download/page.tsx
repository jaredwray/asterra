import type { Metadata } from "next";
import manifestJson from "../../content/downloads.json";
import { DownloadView } from "../../src/components/DownloadView.tsx";
import { parseManifest } from "../../src/download/manifest.ts";
import styles from "./page.module.css";

export const dynamic = "force-static";

export const metadata: Metadata = {
	title: "Download the Asterra app",
	description: "The Asterra app for macOS, Windows and Linux: your Asterra workspaces in one window, with an app lock.",
	alternates: { canonical: "/download" },
};

// The build stops here when content/downloads.json does not obey the rules of src/download/manifest.ts.
const manifest = parseManifest(manifestJson);

export default function DownloadPage() {
	return (
		<section className={styles.page} aria-labelledby="download-title">
			<div className="container">
				<header className={styles.header}>
					<p className="eyebrow">Download</p>
					<h1 id="download-title" className="h2">
						The Asterra app
					</h1>
					<p className="lead">
						Keep each Asterra workspace that you use in one app, with notifications and an app lock. The app is free and
						open source, like the rest of Asterra.
					</p>
				</header>
				<div className={styles.body}>
					<DownloadView manifest={manifest} />
				</div>
			</div>
		</section>
	);
}

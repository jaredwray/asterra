import { ARCH_LABEL, kindLabel, needsBypass, OS_LABEL, sizeLabel } from "../download/labels.ts";
import { installers, latestRelease, type Manifest, type Release } from "../download/manifest.ts";
import { GITHUB_URL } from "../lib/site.ts";
import { CopyButton } from "./CopyButton.tsx";
import { DownloadPicker } from "./DownloadPicker.tsx";
import styles from "./DownloadView.module.css";
import { UnsignedNotice } from "./UnsignedNotice.tsx";

/** The URL of a file of a release. */
export function fileUrl(release: Release, name: string): string {
	return `/download/${release.version}/${name}`;
}

/** One release: the primary buttons, the unsigned notice and the table of files with their SHA-256. */
function ReleaseBlock({ release }: { release: Release }) {
	const files = installers(release);
	const bypass = files.filter(needsBypass);
	return (
		<section className={styles.release} aria-labelledby="release-stable">
			<header className={styles.releaseHeader}>
				<h2 id="release-stable" className="h3">
					Asterra {release.version}
				</h2>
				<p className="small muted">
					Released on <time dateTime={release.date}>{release.date}</time>.{" "}
					<a href={release.notes} rel="noopener">
						Release notes
					</a>
					{" · "}
					<a href={fileUrl(release, "SHA256SUMS")}>SHA256SUMS</a>
					{" · "}
					<a href={fileUrl(release, "THIRD-PARTY-NOTICES.txt")}>Third-party notices</a>
				</p>
			</header>
			<DownloadPicker files={files} version={release.version} />
			{bypass.length > 0 ? <UnsignedNotice oses={[...new Set(bypass.map((file) => file.os))]} /> : null}
			<div className={styles.tableWrap}>
				<table className={styles.files}>
					<caption className="visually-hidden">The files of Asterra {release.version}</caption>
					<thead>
						<tr>
							<th scope="col">File</th>
							<th scope="col">Size</th>
							<th scope="col">SHA-256</th>
						</tr>
					</thead>
					<tbody>
						{files.map((file) => (
							<tr key={file.name}>
								<td>
									<a href={fileUrl(release, file.name)} download>
										{OS_LABEL[file.os]} {kindLabel(file)}, {ARCH_LABEL[file.arch]}
									</a>
									{needsBypass(file) ? <span className={styles.badge}>Unsigned preview</span> : null}
									<span className={`small muted ${styles.fileName}`}>{file.name}</span>
								</td>
								<td className={styles.size}>{sizeLabel(file.size)}</td>
								<td>
									<code className={styles.hash}>{file.sha256}</code>
									<CopyButton text={file.sha256} label={`Copy the SHA-256 of ${file.name}`} />
								</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
		</section>
	);
}

/**
 * The download page body. It renders on the server, so it works with no script. The page shows only the newest
 * stable release. It does not show a preview build: the app gets a preview build only through the update channel.
 */
export function DownloadView({ manifest }: { manifest: Manifest }) {
	const stable = latestRelease(manifest, "stable");
	if (!stable) {
		return (
			<section className={styles.empty} aria-labelledby="no-release">
				<h2 id="no-release" className="h3">
					No release yet
				</h2>
				<p>
					The Asterra app has no release yet. You can build it from the{" "}
					<a href={`${GITHUB_URL}/tree/main/apps/client`} rel="noopener">
						source on GitHub
					</a>
					.
				</p>
			</section>
		);
	}
	return (
		<>
			<ReleaseBlock release={stable} />
			<section className={styles.verify} aria-labelledby="verify">
				<h2 id="verify" className="h3">
					Check a download
				</h2>
				<p>Compare the SHA-256 of the file with the value in the table. On macOS or Linux, use this command:</p>
				<pre className={styles.command}>
					<code>shasum -a 256 &lt;file&gt;</code>
				</pre>
				<p>On Windows, use this PowerShell command:</p>
				<pre className={styles.command}>
					<code>Get-FileHash &lt;file&gt;</code>
				</pre>
				<p>
					The GitHub Release of Asterra {stable.version} holds the same files and the same SHA256SUMS. Compare the two
					if you want a second source.
				</p>
			</section>
		</>
	);
}

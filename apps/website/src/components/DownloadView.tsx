import { ARCH_LABEL, kindLabel, needsBypass, OS_LABEL, sizeLabel } from "../download/labels.ts";
import { COMMITS_URL, installers, latestRelease, type Manifest, type Release } from "../download/manifest.ts";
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
function ReleaseBlock({ release, headingId, title }: { release: Release; headingId: string; title: string }) {
	const files = installers(release);
	const bypass = files.filter(needsBypass);
	return (
		<section className={styles.release} aria-labelledby={headingId}>
			<header className={styles.releaseHeader}>
				<h2 id={headingId} className="h3">
					{title} {release.version}
				</h2>
				<p className="small muted">
					Released on <time dateTime={release.date}>{release.date}</time>.{" "}
					<a href={release.notes} rel="noopener">
						{/* A preview build has no GitHub Release: its notes are the commits of the build. */}
						{release.notes.startsWith(COMMITS_URL) ? "Commits of this build" : "Release notes"}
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

/** The download page body. It renders on the server, so it works with no script. */
export function DownloadView({ manifest }: { manifest: Manifest }) {
	const stable = latestRelease(manifest, "stable");
	const preview = latestRelease(manifest, "preview");
	const newerPreview = preview && preview !== stable ? preview : null;
	if (!stable && !newerPreview) {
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
			{stable ? <ReleaseBlock release={stable} headingId="release-stable" title="Asterra" /> : null}
			{newerPreview ? (
				<ReleaseBlock release={newerPreview} headingId="release-preview" title="Asterra preview" />
			) : null}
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
				{stable ? (
					<p>
						The GitHub Release of Asterra {stable.version} holds the same files and the same SHA256SUMS. Compare the two
						if you want a second source.
					</p>
				) : null}
			</section>
		</>
	);
}

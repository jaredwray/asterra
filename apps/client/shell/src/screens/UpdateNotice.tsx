import { useCallback, useEffect, useState } from "react";
import { errorText, type Native, type UpdateStatus } from "../native.ts";

/**
 * The update state of the app. It reads `updateStatus` at the start and after each `update-changed` event. The
 * shell renders this only while the app is unlocked: the core refuses the call while the app is locked.
 */
export function useUpdateStatus(native: Native): [UpdateStatus | null, (next: UpdateStatus) => void] {
	const [status, setStatus] = useState<UpdateStatus | null>(null);
	useEffect(() => {
		let stopped = false;
		const read = () =>
			void native.updateStatus().then(
				(next) => {
					if (!stopped) setStatus(next);
				},
				() => {},
			);
		const stop = native.onUpdateChanged(read);
		read();
		return () => {
			stopped = true;
			stop();
		};
	}, [native]);
	return [status, setStatus];
}

/** The size of a download, in megabytes. */
function megabytes(bytes: number): string {
	return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** The notice of a new version: Install and restart, Later, and the release notes in the system browser. */
export function UpdateNotice({ native }: { native: Native }) {
	const [status, setStatus] = useUpdateStatus(native);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);

	const install = useCallback(async () => {
		setBusy(true);
		setError("");
		try {
			await native.updateInstall();
		} catch (reason) {
			setError(errorText(reason));
		} finally {
			setBusy(false);
		}
	}, [native]);

	const later = useCallback(async () => {
		setError("");
		try {
			setStatus(await native.updateLater());
		} catch (reason) {
			setError(errorText(reason));
		}
	}, [native, setStatus]);

	if (!status?.notice) return null;
	const phase = status.phase;
	if (phase.kind !== "available" && phase.kind !== "downloading") return null;
	const downloading = phase.kind === "downloading";
	return (
		<section className="update" aria-labelledby="update-title">
			<h2 id="update-title" className="update-title">
				Asterra {phase.version} is available
			</h2>
			<p className="status" role="status">
				{downloading
					? `The app downloads the update: ${megabytes(phase.done)}${phase.total ? ` of ${megabytes(phase.total)}` : ""}. Then it restarts.`
					: ""}
			</p>
			{error && (
				<p className="error" role="alert">
					{error}
				</p>
			)}
			<div className="actions">
				<button
					type="button"
					className="button button-primary"
					disabled={busy || downloading}
					onClick={() => void install()}
				>
					Install and restart
				</button>
				<button type="button" className="button" disabled={busy || downloading} onClick={() => void later()}>
					Later
				</button>
				{phase.notes && (
					// The core opens exactly this link in the system browser, because the shell shows only its own pages.
					<a className="button" href={phase.notes}>
						Release notes
					</a>
				)}
			</div>
		</section>
	);
}

import { useId, useState } from "react";
import { OfflineNotSupported, offlineMode } from "../../offline/mode.ts";
import { setOfflineStatus, useOfflineStatus } from "../../offline/status.ts";
import { useSession } from "../auth/session.tsx";

/**
 * Settings › Account: offline mode on this device. It shows only in the Asterra app. An admin must allow offline
 * mode for the organization first. The Rust core keeps the choice, so a different person on the same workspace
 * does not get it.
 */
export function OfflineDevice() {
	const { whoami } = useSession();
	const status = useOfflineStatus();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const heading = useId();
	const offline = offlineMode();
	if (!offline) return null;

	async function change(on: boolean) {
		if (!offline) return;
		setBusy(true);
		setError(null);
		try {
			if (on) setOfflineStatus(await offline.turnOn(whoami));
			else {
				await offline.turnOff();
				setOfflineStatus(status && { ...status, on: false, saved: false });
			}
		} catch (error) {
			setError(
				error instanceof OfflineNotSupported
					? "This device does not support offline mode."
					: on
						? "The app could not turn on offline mode. Unlock the app, examine your connection, then try again."
						: "The app could not turn off offline mode. Try again.",
			);
		} finally {
			setBusy(false);
		}
	}

	return (
		<section className="panel" aria-labelledby={heading}>
			<h2 id={heading} className="panel-title">
				Offline mode
			</h2>
			<div className="panel-card setting-action">
				<p className="setting-action-text">{describe(status)}</p>
				{status?.allowed && (
					<button type="button" className="button" disabled={busy} onClick={() => void change(!status.on)}>
						{busy ? "Please wait…" : status.on ? "Turn off on this device" : "Turn on for this device"}
					</button>
				)}
			</div>
			{error && (
				<p className="form-error" role="alert">
					{error}
				</p>
			)}
		</section>
	);
}

function describe(status: ReturnType<typeof useOfflineStatus>): string {
	if (status === null) return "Reading the offline setting…";
	if (!status.allowed) return "Your organization does not allow offline mode.";
	if (!status.on)
		return "Offline mode is off. Turn it on, and this workspace opens on this device with no network. The app lock protects the saved copy.";
	return status.saved
		? "Offline mode is on. Saved on this device."
		: "Offline mode is on. The app is saving a copy on this device.";
}

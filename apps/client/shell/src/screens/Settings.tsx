import { isDesktopPlatform } from "@asterra/contracts/native-bridge";
import { useEffect, useState } from "react";
import {
	type AppInfo,
	type AppSettings,
	errorText,
	LOCK_AFTER_CHOICES,
	type LockStatus,
	type Native,
	type UpdateChannel,
} from "../native.ts";
import { useUpdateStatus } from "./UpdateNotice.tsx";

/** The words of the last check in Settings. */
function checkResult(phase: ReturnType<typeof useUpdateStatus>[0]): string {
	if (!phase) return "";
	switch (phase.phase.kind) {
		case "checking":
			return "The app checks for updates.";
		case "current":
			return "Asterra is up to date.";
		case "available":
		case "downloading":
			return `Asterra ${phase.phase.version} is available.`;
		case "error":
			return phase.phase.message;
		default:
			return "";
	}
}

/** The settings of the app on this device: the app lock, the tray, the start at sign-in and the updates. */
export function Settings({
	native,
	lock,
	onLockChanged,
}: {
	native: Native;
	lock: LockStatus;
	onLockChanged(status: LockStatus): void;
}) {
	const [saved, setSaved] = useState<AppSettings | null>(null);
	const [draft, setDraft] = useState<AppSettings | null>(null);
	const [info, setInfo] = useState<AppInfo | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [status, setStatus] = useState("");
	const [update, setUpdate] = useUpdateStatus(native);
	const [checking, setChecking] = useState(false);

	useEffect(() => {
		let stopped = false;
		void Promise.all([native.settingsGet(), native.appInfo()]).then(
			([settings, app]) => {
				if (stopped) return;
				setSaved(settings);
				setDraft(settings);
				setInfo(app);
			},
			(reason) => {
				if (!stopped) setError(errorText(reason));
			},
		);
		return () => {
			stopped = true;
		};
	}, [native]);

	async function run(work: () => Promise<void>) {
		setBusy(true);
		setError("");
		setStatus("");
		try {
			await work();
		} catch (reason) {
			setError(errorText(reason));
		} finally {
			setBusy(false);
		}
	}

	if (!draft || !saved) {
		return error ? (
			<p className="error" role="alert">
				{error}
			</p>
		) : null;
	}
	const changed = JSON.stringify(draft) !== JSON.stringify(saved);
	const desktop = info !== null && isDesktopPlatform(info.platform);

	return (
		<section aria-labelledby="settings-title">
			<h2 id="settings-title">Settings</h2>
			<form
				className="form"
				onSubmit={(event) => {
					event.preventDefault();
					void run(async () => {
						// A change of the lock asks the operating system for a biometric or the device credential first.
						const next = await native.settingsSet(draft);
						setSaved(next);
						setDraft(next);
						onLockChanged(await native.lockStatus());
						setStatus("The settings are saved.");
					});
				}}
			>
				<fieldset disabled={busy}>
					<legend>App lock</legend>
					<label className="check">
						<input
							type="checkbox"
							checked={draft.lock_enabled}
							// A device with no biometric cannot turn the lock on. It can turn off a lock that is on.
							disabled={!lock.supported && !saved.lock_enabled}
							aria-describedby="lock-hint"
							onChange={(event) => setDraft({ ...draft, lock_enabled: event.target.checked })}
						/>{" "}
						Lock the app with a biometric or the device password
					</label>
					<p id="lock-hint" className="hint">
						{lock.supported || saved.lock_enabled
							? "While the app is locked, it hides the content of each workspace and shows notifications without text."
							: "This device has no biometric, so the app cannot lock."}
					</p>
					<label>
						Lock the app
						<select
							className="input"
							value={draft.lock_after_secs}
							disabled={!draft.lock_enabled}
							onChange={(event) => setDraft({ ...draft, lock_after_secs: Number(event.target.value) })}
						>
							{LOCK_AFTER_CHOICES.map((choice) => (
								<option key={choice.value} value={choice.value}>
									{choice.label}
								</option>
							))}
						</select>
					</label>
				</fieldset>
				{desktop && (
					<fieldset disabled={busy}>
						<legend>Window</legend>
						<label className="check">
							<input
								type="checkbox"
								checked={draft.close_to_tray}
								onChange={(event) => setDraft({ ...draft, close_to_tray: event.target.checked })}
							/>{" "}
							Keep the app in the tray when you close the last window
						</label>
						<label className="check">
							<input
								type="checkbox"
								checked={draft.start_at_login}
								onChange={(event) => setDraft({ ...draft, start_at_login: event.target.checked })}
							/>{" "}
							Open Asterra when you sign in to the computer
						</label>
					</fieldset>
				)}
				{desktop && update && (
					<fieldset disabled={busy}>
						<legend>Updates</legend>
						{update.available_in_build ? (
							<>
								<label className="check">
									<input
										type="checkbox"
										checked={draft.update_check}
										onChange={(event) => setDraft({ ...draft, update_check: event.target.checked })}
									/>{" "}
									Check for updates
								</label>
								<label>
									Update channel
									<select
										className="input"
										value={draft.update_channel}
										aria-describedby="channel-hint"
										onChange={(event) => setDraft({ ...draft, update_channel: event.target.value as UpdateChannel })}
									>
										<option value="stable">Stable</option>
										<option value="preview">Preview</option>
									</select>
								</label>
								<p id="channel-hint" className="hint">
									A preview version comes before the stable version, and it can have more bugs.
								</p>
								<div className="actions">
									<button
										type="button"
										className="button"
										disabled={checking || update.phase.kind === "downloading"}
										onClick={() => {
											setChecking(true);
											setError("");
											native.updateCheck().then(
												(next) => {
													setUpdate(next);
													setChecking(false);
												},
												(reason) => {
													setError(errorText(reason));
													setChecking(false);
												},
											);
										}}
									>
										Check now
									</button>
								</div>
								<p className="hint" role="status">
									{checkResult(update)}
								</p>
							</>
						) : (
							<p className="hint">Updates are not available in this build.</p>
						)}
					</fieldset>
				)}
				{error && (
					<p className="error" role="alert">
						{error}
					</p>
				)}
				<p className="status" role="status">
					{status}
				</p>
				<div className="actions">
					<button type="submit" className="button button-primary" disabled={busy || !changed}>
						Save settings
					</button>
					{lock.state === "unlocked" && (
						<button
							type="button"
							className="button"
							disabled={busy}
							onClick={() => void run(async () => onLockChanged(await native.lockNow()))}
						>
							Lock now
						</button>
					)}
				</div>
			</form>
			{info && <p className="hint">Asterra app {info.version}</p>}
		</section>
	);
}

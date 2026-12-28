import { VERSION_LIMITS, type VersionSettings } from "@asterra/contracts";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { useToast } from "../../lib/toast.tsx";
import { draftOf, isChanged, settingsChange, type VersionDraft, warningOf } from "./versionSettingsModel.ts";

/** Admin › General: how long the versions of docs and sheets stay (`versions.update_settings`). */
export function VersionSettingsCard() {
	const toast = useToast();
	const [settings, setSettings] = useState<VersionSettings | null>(null);
	const [draft, setDraft] = useState<VersionDraft | null>(null);
	const [busy, setBusy] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const ids = { heading: useId(), days: useId(), hint: useId() };

	const load = useCallback(async () => {
		setLoadError(null);
		try {
			const loaded = await api.call("versions.get_settings");
			setSettings(loaded);
			setDraft(draftOf(loaded));
		} catch (caught) {
			setLoadError(errorMessage(caught));
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	const dirty = settings !== null && draft !== null && isChanged(draft, settings);
	const warning = settings !== null && draft !== null ? warningOf(draft, settings) : null;

	async function save(event: FormEvent) {
		event.preventDefault();
		if (draft === null) return;
		const check = settingsChange(draft);
		if (!check.ok) {
			setError(check.error);
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const saved = await api.call("versions.update_settings", check.change);
			setSettings(saved);
			setDraft(draftOf(saved));
			toast({ message: "The setting of the version history is saved." });
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<section className="panel">
			{draft === null && !loadError && (
				<p className="panel-card panel-empty">Loading the setting of the version history…</p>
			)}
			{draft === null && loadError && (
				<div role="alert">
					<p className="form-error">{loadError}</p>
					<button type="button" className="button" onClick={() => void load()}>
						Try again
					</button>
				</div>
			)}
			{draft && (
				<form className="panel-card panel-form" onSubmit={save} noValidate aria-labelledby={ids.heading}>
					<h2 id={ids.heading} className="panel-title">
						Version history
					</h2>
					<p className="field-hint">
						Docs and sheets keep their older versions. Text that somebody deleted stays in them, and each editor of the
						document can read it. A version with a name has no time limit.
					</p>
					<label className="check-row">
						<input
							type="radio"
							name={ids.heading}
							checked={draft.limited}
							onChange={() => setDraft({ ...draft, limited: true })}
							disabled={busy}
						/>
						<span>Keep versions for a number of days</span>
					</label>
					{draft.limited && (
						<div className="field">
							<label htmlFor={ids.days} className="field-label">
								Days after a change replaced the version
							</label>
							<input
								id={ids.days}
								className="input"
								type="number"
								inputMode="numeric"
								min={VERSION_LIMITS.minDays}
								max={VERSION_LIMITS.maxDays}
								step="1"
								value={draft.days}
								onChange={(event) => setDraft({ ...draft, days: event.target.value })}
								aria-describedby={ids.hint}
								disabled={busy}
							/>
							<p id={ids.hint} className="field-hint">
								From {VERSION_LIMITS.minDays} to {VERSION_LIMITS.maxDays}. The default is {VERSION_LIMITS.defaultDays}.
							</p>
						</div>
					)}
					<label className="check-row">
						<input
							type="radio"
							name={ids.heading}
							checked={!draft.limited}
							onChange={() => setDraft({ ...draft, limited: false })}
							disabled={busy}
						/>
						<span>No time limit</span>
					</label>
					{/* The status is always there, so a screen reader reads a text that comes later. */}
					<p className="field-hint" role="status">
						{warning}
					</p>
					{error && (
						<p className="form-error" role="alert">
							{error}
						</p>
					)}
					<div className="form-actions">
						<button type="submit" className="button button-primary" disabled={busy || !dirty}>
							{busy ? "Please wait…" : "Save version history"}
						</button>
					</div>
				</form>
			)}
		</section>
	);
}

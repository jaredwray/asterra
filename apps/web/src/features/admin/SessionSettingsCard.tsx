import { SESSION_LIMITS, type SessionSettings } from "@asterra/contracts";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { useToast } from "../../lib/toast.tsx";
import { draftOf, isChanged, type SessionDraft, settingsChange } from "./sessionSettingsModel.ts";

/**
 * Admin › General: the session settings of the organization (`directory.update_session_settings`). A browser
 * session ends after 30 days without use. The admin can also set an absolute limit in days from the sign-in.
 */
export function SessionSettingsCard() {
	const toast = useToast();
	const [settings, setSettings] = useState<SessionSettings | null>(null);
	const [draft, setDraft] = useState<SessionDraft | null>(null);
	const [busy, setBusy] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const ids = { heading: useId(), days: useId(), hint: useId() };

	const load = useCallback(async () => {
		setLoadError(null);
		try {
			const loaded = await api.call("directory.get_session_settings");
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
			const saved = await api.call("directory.update_session_settings", check.change);
			setSettings(saved);
			setDraft(draftOf(saved));
			toast({ message: "The session settings are saved." });
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<section className="panel">
			{draft === null && !loadError && <p className="panel-card panel-empty">Loading the session settings…</p>}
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
						Sessions
					</h2>
					<p className="field-hint">
						A person stays signed in on a browser while they use Asterra. A session ends after {SESSION_LIMITS.idleDays}{" "}
						days without use. The person then signs in again, and the notifications of that browser stop until they do.
					</p>
					<label className="check-row">
						<input
							type="checkbox"
							className="checkbox"
							checked={draft.limited}
							onChange={() => setDraft({ ...draft, limited: !draft.limited })}
							disabled={busy}
						/>
						<span>
							Make each person sign in again after a number of days
							<span className="check-hint">
								A session then ends this number of days after the sign-in, also when the person uses it each day.
							</span>
						</span>
					</label>
					{draft.limited && (
						<div className="field">
							<label htmlFor={ids.days} className="field-label">
								Days from the sign-in
							</label>
							<input
								id={ids.days}
								className="input"
								type="number"
								inputMode="numeric"
								min="1"
								max={SESSION_LIMITS.maxDaysMax}
								step="1"
								value={draft.days}
								onChange={(event) => setDraft({ ...draft, days: event.target.value })}
								aria-describedby={ids.hint}
								disabled={busy}
							/>
							<p id={ids.hint} className="field-hint">
								From 1 to {SESSION_LIMITS.maxDaysMax}. A lower limit applies at once: each session that is older than
								the limit ends, also your session.
							</p>
						</div>
					)}
					{error && (
						<p className="form-error" role="alert">
							{error}
						</p>
					)}
					<div className="form-actions">
						<button type="submit" className="button button-primary" disabled={busy || !dirty}>
							{busy ? "Please wait…" : "Save session settings"}
						</button>
					</div>
				</form>
			)}
		</section>
	);
}

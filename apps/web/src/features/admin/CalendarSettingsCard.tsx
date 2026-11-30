import type { CalendarOrgSettings } from "@asterra/contracts";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { useToast } from "../../lib/toast.tsx";
import { type CalendarDraft, draftOf, settingsChange } from "./calendarSettingsModel.ts";

/**
 * Admin › Calendar: the calendar settings of the organization (`calendar.update_org_settings`). The limit of the
 * attendees that one agent or service account adds to the calendar of one person, in one hour and in one day.
 */
export function CalendarSettingsCard() {
	const toast = useToast();
	const [settings, setSettings] = useState<CalendarOrgSettings | null>(null);
	const [draft, setDraft] = useState<CalendarDraft | null>(null);
	const [busy, setBusy] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const ids = { hour: useId(), day: useId(), hint: useId() };

	const load = useCallback(async () => {
		setLoadError(null);
		try {
			const loaded = await api.call("calendar.get_org_settings");
			setSettings(loaded);
			setDraft(draftOf(loaded));
		} catch (caught) {
			setLoadError(errorMessage(caught));
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	const dirty =
		settings !== null &&
		draft !== null &&
		(draft.perHour !== String(settings.delegate_invites.per_hour) ||
			draft.perDay !== String(settings.delegate_invites.per_day));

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
			const saved = await api.call("calendar.update_org_settings", check.change);
			setSettings(saved);
			setDraft(draftOf(saved));
			toast({ message: "The limit of agents is saved." });
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<section className="panel">
			<div className="panel-heading">
				<p className="panel-intro">The calendar settings of your organization.</p>
			</div>
			{draft === null && !loadError && <p className="panel-card panel-empty">Loading the calendar settings…</p>}
			{draft === null && loadError && (
				<div role="alert">
					<p className="form-error">{loadError}</p>
					<button type="button" className="button" onClick={() => void load()}>
						Try again
					</button>
				</div>
			)}
			{draft && (
				<form className="panel-card mailbox-settings-card" onSubmit={save} noValidate>
					<h2 className="panel-title">Invitations from agents</h2>
					<p id={ids.hint} className="field-hint">
						An agent or a service account that schedules for a person can add this many attendees to the calendar of
						that person. People and addresses by mail count. The person and the people who schedule for them have no
						limit. More gives an error to the agent, and it must wait.
					</p>
					<div className="field">
						<label htmlFor={ids.hour} className="field-label">
							Attendees in one hour
						</label>
						<input
							id={ids.hour}
							className="input"
							type="number"
							inputMode="numeric"
							min="1"
							step="1"
							value={draft.perHour}
							onChange={(event) => setDraft({ ...draft, perHour: event.target.value })}
							aria-describedby={ids.hint}
							disabled={busy}
						/>
					</div>
					<div className="field">
						<label htmlFor={ids.day} className="field-label">
							Attendees in one day
						</label>
						<input
							id={ids.day}
							className="input"
							type="number"
							inputMode="numeric"
							min="1"
							step="1"
							value={draft.perDay}
							onChange={(event) => setDraft({ ...draft, perDay: event.target.value })}
							aria-describedby={ids.hint}
							disabled={busy}
						/>
					</div>
					{error && (
						<p className="form-error" role="alert">
							{error}
						</p>
					)}
					<div className="dialog-actions">
						<button type="submit" className="button button-primary" disabled={busy || !dirty}>
							{busy ? "Saving…" : "Save"}
						</button>
					</div>
				</form>
			)}
		</section>
	);
}

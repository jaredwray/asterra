import { SERVICE_NAMES, SERVICES, type Service, type ServiceSettings } from "@asterra/contracts";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { Icon } from "../../lib/icons.tsx";
import { useToast } from "../../lib/toast.tsx";
import { useSession } from "../auth/session.tsx";

/** What stops while the service is off. */
const HINTS: Readonly<Record<Service, string>> = {
	mail: "While Mail is off, Asterra rejects each message from outside, and the sender gets it back. Nobody sends mail or invites new guests by mail.",
	calendar: "While Calendar is off, nobody gets a reminder, and other people do not see free and busy times.",
	chat: "While Chat is off, incoming webhooks are refused. Scheduled messages wait until Chat is on.",
	meet: "While Meet is off, nobody joins a call. A person who is in a call stays in it.",
	drive: "Docs and Sheets are part of Drive. While Drive is off, a public document does not open.",
};

/**
 * Admin › General: the core services of the organization (`directory.update_service_settings`). A service that is off
 * is not in the app, in REST or in MCP. Its data stays.
 */
export function ServiceSettingsCard() {
	const toast = useToast();
	const { refresh } = useSession();
	const [saved, setSaved] = useState<ServiceSettings | null>(null);
	const [form, setForm] = useState<ServiceSettings | null>(null);
	const [busy, setBusy] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const ids = { heading: useId(), hint: useId() };

	const load = useCallback(async () => {
		setLoadError(null);
		try {
			const settings = await api.call("directory.get_service_settings");
			setSaved(settings);
			setForm(settings);
		} catch (caught) {
			setLoadError(errorMessage(caught));
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	if (saved === null || form === null) {
		return (
			<section className="panel">
				{loadError ? (
					<div role="alert">
						<p className="form-error">{loadError}</p>
						<button type="button" className="button" onClick={() => void load()}>
							Try again
						</button>
					</div>
				) : (
					<p className="panel-card panel-empty">Loading the services…</p>
				)}
			</section>
		);
	}

	const changed = SERVICES.filter((service) => form[service] !== saved[service]);
	const off = SERVICES.filter((service) => !saved[service]).map((service) => SERVICE_NAMES[service]);

	async function save(event: FormEvent) {
		event.preventDefault();
		if (form === null || changed.length === 0) return;
		setBusy(true);
		setError(null);
		try {
			// Only the changed services, so a change of a different admin stays.
			const change = Object.fromEntries(changed.map((service) => [service, form[service]]));
			const next = await api.call("directory.update_service_settings", change);
			setSaved(next);
			setForm(next);
			toast({ message: "The services are saved." });
			// The rail and the pages of this tab follow at once. When this fails, the next load of the app shows them.
			await refresh().catch(() => {});
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<section className="panel">
			<div className="panel-heading">
				<p className="panel-intro">The general settings of your organization.</p>
			</div>
			<form className="panel-card panel-form" onSubmit={save} noValidate aria-labelledby={ids.heading}>
				<h2 id={ids.heading} className="panel-title">
					Services
				</h2>
				<p id={ids.hint} className="field-hint">
					Select the services that your organization uses. A service that is off does not show in Asterra, and no
					person, agent or API client can use it. Its data stays, and it shows again when you turn the service on.
				</p>
				{off.length > 0 && (
					<div className="notice notice-warning" role="status">
						<Icon name="warning" size={16} className="notice-icon" />
						<span>Off now: {off.join(", ")}.</span>
					</div>
				)}
				{SERVICES.map((service) => (
					<label key={service} className="check-row">
						<input
							type="checkbox"
							className="checkbox"
							checked={form[service]}
							onChange={() => setForm({ ...form, [service]: !form[service] })}
							disabled={busy}
						/>
						<span>
							{SERVICE_NAMES[service]}
							<span className="check-hint">{HINTS[service]}</span>
						</span>
					</label>
				))}
				{error && (
					<p className="form-error" role="alert">
						{error}
					</p>
				)}
				<div className="form-actions">
					<button type="submit" className="button button-primary" disabled={busy || changed.length === 0}>
						{busy ? "Please wait…" : "Save the services"}
					</button>
				</div>
			</form>
		</section>
	);
}

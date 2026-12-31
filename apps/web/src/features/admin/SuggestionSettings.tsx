import type { AgentSuggestions, CommentSettings, Principal } from "@asterra/contracts";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { Select } from "../../lib/Select.tsx";
import { useToast } from "../../lib/toast.tsx";

/** Admin › General: the default that lets agents accept suggestions in docs (`comments.update_settings`). */
export function SuggestionSettingsCard() {
	const toast = useToast();
	const [settings, setSettings] = useState<CommentSettings | null>(null);
	const [accept, setAccept] = useState(false);
	const [busy, setBusy] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const headingId = useId();

	const load = useCallback(async () => {
		setLoadError(null);
		try {
			const loaded = await api.call("comments.get_settings");
			setSettings(loaded);
			setAccept(loaded.agents_accept);
		} catch (caught) {
			setLoadError(errorMessage(caught));
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	async function save(event: FormEvent) {
		event.preventDefault();
		setBusy(true);
		setError(null);
		try {
			setSettings(await api.call("comments.update_settings", { agents_accept: accept }));
			toast({ message: "The setting of suggestions is saved." });
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<section className="panel">
			{settings === null && !loadError && <p className="panel-card panel-empty">Loading the setting of suggestions…</p>}
			{settings === null && loadError && (
				<div role="alert">
					<p className="form-error">{loadError}</p>
					<button type="button" className="button" onClick={() => void load()}>
						Try again
					</button>
				</div>
			)}
			{settings && (
				<form className="panel-card panel-form" onSubmit={save} aria-labelledby={headingId}>
					<h2 id={headingId} className="panel-title">
						Suggestions
					</h2>
					<p className="field-hint">
						A person or an agent can suggest a change of the text of a doc. A person with the editor role can always
						accept it. This is the default for each agent and service account. The page of an agent can have a different
						value.
					</p>
					<label className="check-row">
						<input
							type="checkbox"
							checked={accept}
							onChange={(event) => setAccept(event.target.checked)}
							disabled={busy}
						/>
						<span>
							Let agents accept suggestions
							<span className="check-hint">An agent can then accept a suggestion in each doc that it can edit.</span>
						</span>
					</label>
					{error && (
						<p className="form-error" role="alert">
							{error}
						</p>
					)}
					<div className="form-actions">
						<button
							type="submit"
							className="button button-primary"
							disabled={busy || accept === settings.agents_accept}
						>
							{busy ? "Please wait…" : "Save suggestions"}
						</button>
					</div>
				</form>
			)}
		</section>
	);
}

const SETTINGS: { value: AgentSuggestions["setting"]; label: string }[] = [
	{ value: "default", label: "Use the default of the organization" },
	{ value: "on", label: "On" },
	{ value: "off", label: "Off" },
];

/** The value of one agent or one service account (`directory.update_agent_suggestions`). */
export function AgentSuggestionsPart({ agent, onChanged }: { agent: Principal; onChanged: () => void }) {
	const toast = useToast();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const ids = { field: useId(), hint: useId() };
	const saved = agent.suggestion_accept;
	if (!saved) return null;

	async function save(accept: AgentSuggestions["setting"]) {
		setBusy(true);
		setError(null);
		try {
			await api.call("directory.update_agent_suggestions", { principal_id: agent.id, accept });
			toast({ message: `The setting of ${agent.display_name} is saved.` });
			onChanged();
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<section className="admin-card-form" aria-label={`Suggestions of ${agent.display_name}`}>
			<div className="field">
				<label htmlFor={ids.field} className="subpanel-title">
					Accept suggestions in docs
				</label>
				<Select
					id={ids.field}
					value={saved.setting}
					options={SETTINGS}
					onChange={(accept) => void save(accept)}
					aria-describedby={ids.hint}
					disabled={busy}
				/>
				<p id={ids.hint} className="field-hint">
					The agent needs the editor role for the doc too. It cannot change this setting.
				</p>
			</div>
			<p className="field-hint" role="status">
				{agent.display_name} {saved.allowed ? "can" : "cannot"} accept suggestions.
			</p>
			{error && (
				<p className="form-error" role="alert">
					{error}
				</p>
			)}
		</section>
	);
}

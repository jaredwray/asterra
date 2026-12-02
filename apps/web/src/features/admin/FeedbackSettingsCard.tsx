import type { FeedbackSettings } from "@asterra/contracts";
import { FEEDBACK_SITE_URL } from "@asterra/contracts";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { Icon } from "../../lib/icons.tsx";
import { useToast } from "../../lib/toast.tsx";
import { FEEDBACK_CHANGED_EVENT } from "../feedback/useFeedbackStatus.ts";

const SITE = `${FEEDBACK_SITE_URL}/feedback`;

/**
 * Admin › General: feedback (`feedback.update_settings`). When it is on, the rail shows a Feedback button, and
 * each report goes to the public website of Asterra. It is off by default.
 */
export function FeedbackSettingsCard() {
	const toast = useToast();
	const [saved, setSaved] = useState<FeedbackSettings | null>(null);
	const [enabled, setEnabled] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const heading = useId();

	const load = useCallback(async () => {
		setError(null);
		try {
			const settings = await api.call("feedback.get_settings");
			setSaved(settings);
			setEnabled(settings.enabled);
		} catch (caught) {
			setError(errorMessage(caught));
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	if (saved === null) {
		return (
			<section className="panel">
				{error ? (
					<div role="alert">
						<p className="form-error">{error}</p>
						<button type="button" className="button" onClick={() => void load()}>
							Try again
						</button>
					</div>
				) : (
					<p className="panel-card panel-empty">Loading the general settings…</p>
				)}
			</section>
		);
	}

	const settings = saved;
	const dirty = enabled !== settings.enabled;

	async function save(event: FormEvent) {
		event.preventDefault();
		if (!dirty) return;
		setBusy(true);
		setError(null);
		try {
			const next = await api.call("feedback.update_settings", { enabled });
			setSaved(next);
			setEnabled(next.enabled);
			window.dispatchEvent(new Event(FEEDBACK_CHANGED_EVENT));
			toast({ message: "The feedback settings are saved." });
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
			<form className="panel-card panel-form" onSubmit={save} noValidate aria-labelledby={heading}>
				<h2 id={heading} className="panel-title">
					Feedback
				</h2>
				<div className={settings.enabled ? "notice notice-ok" : "notice notice-warning"} role="status">
					<Icon
						name={settings.enabled ? "check" : "warning"}
						size={16}
						className={settings.enabled ? "notice-icon notice-icon-ok" : "notice-icon"}
					/>
					<span>
						{settings.enabled
							? `People can send feedback. Each report goes to ${SITE}.`
							: "Feedback is off. People see no Feedback button."}
					</span>
				</div>
				<label className="check-row">
					<input
						type="checkbox"
						className="checkbox"
						checked={enabled}
						onChange={() => setEnabled(!enabled)}
						disabled={busy}
					/>
					<span>
						Let people send feedback
						<span className="check-hint">
							The rail shows a Feedback button. A person reports a bug or sends an idea, with screenshots or a screen
							recording if they want. The report goes to the public website of Asterra. The person completes a human
							check there, and a maintainer approves the post. Then each person on the internet can read it and vote on
							it. The links of the attachments name the host of this instance. The person chooses to show their name.
							Agents cannot send feedback.
						</span>
					</span>
				</label>
				{error && (
					<p className="form-error" role="alert">
						{error}
					</p>
				)}
				<div className="form-actions">
					<button type="submit" className="button button-primary" disabled={busy || !dirty}>
						{busy ? "Please wait…" : "Save feedback settings"}
					</button>
				</div>
			</form>
		</section>
	);
}

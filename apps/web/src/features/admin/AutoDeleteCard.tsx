import { MAIL_LIMITS, type MailOrgSettings } from "@asterra/contracts";
import { type FormEvent, useId, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { useToast } from "../../lib/toast.tsx";
import { type OrgDraft, orgChange, orgChanged, orgDraftOf, orgWarning } from "../mail/autoDelete.ts";

/**
 * The Auto delete card of Admin › Mail (`auto_delete` of `mail.update_org_settings`): the default of each mailbox,
 * its days, and if a mailbox can choose. It has a Save button, because a change can erase mail.
 */
export function AutoDeleteCard({
	settings,
	onSaved,
}: {
	settings: MailOrgSettings;
	onSaved: (settings: MailOrgSettings) => void;
}) {
	const toast = useToast();
	const saved = settings.auto_delete;
	const ids = { heading: useId(), days: useId(), hint: useId() };
	/** The fields that the person changed. Null while they show the saved setting. */
	const [changed, setChanged] = useState<OrgDraft | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const draft = changed ?? orgDraftOf(saved);

	async function save(event: FormEvent) {
		event.preventDefault();
		const check = orgChange(draft, saved);
		if (!check.ok) return setError(check.error);
		setBusy(true);
		setError(null);
		try {
			onSaved(await api.call("mail.update_org_settings", { auto_delete: check.change }));
			setChanged(null);
			toast({ message: "The auto delete setting is saved." });
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<form className="panel-card mailbox-settings-card" onSubmit={save} noValidate aria-labelledby={ids.heading}>
			<h2 id={ids.heading} className="panel-title">
				Auto delete
			</h2>
			<label className="check-row">
				<input
					type="checkbox"
					className="checkbox"
					checked={draft.enabled}
					onChange={() => setChanged({ ...draft, enabled: !draft.enabled })}
					disabled={busy}
				/>
				<span>
					Erase old mail in Trash and Spam in each mailbox
					<span className="check-hint">
						Asterra looks one time each day. It erases mail that stayed in Trash or Spam for the number of days, and
						nobody can restore that mail. Other mail always stays. This default is for the mailboxes of people, agents
						and service accounts, and for shared mailboxes.
					</span>
				</span>
			</label>
			{draft.enabled && (
				<>
					<label htmlFor={ids.days} className="field-label">
						Days that mail stays in Trash or Spam
					</label>
					<input
						id={ids.days}
						className="input input-days"
						type="number"
						inputMode="numeric"
						min={1}
						max={MAIL_LIMITS.autoDeleteMaxDays}
						step="1"
						value={draft.days}
						onChange={(event) => setChanged({ ...draft, days: event.target.value })}
						aria-describedby={ids.hint}
						disabled={busy}
					/>
					<p id={ids.hint} className="field-hint">
						From 1 to {MAIL_LIMITS.autoDeleteMaxDays}. The days start when the mail goes to Trash or Spam.
					</p>
				</>
			)}
			<label className="check-row">
				<input
					type="checkbox"
					className="checkbox"
					checked={draft.allowOverride}
					onChange={() => setChanged({ ...draft, allowOverride: !draft.allowOverride })}
					disabled={busy}
				/>
				<span>
					Let each mailbox choose its own setting
					<span className="check-hint">
						A person can then set different days, or turn auto delete on or off, in the settings of the mailbox. The
						mailboxes of agents and service accounts always use the setting of the organization.
					</span>
				</span>
			</label>
			{/* The status is always there, so a screen reader reads a text that comes later. */}
			<p className="field-hint" role="status">
				{orgWarning(draft, saved)}
			</p>
			{error && (
				<p className="form-error" role="alert">
					{error}
				</p>
			)}
			<button type="submit" className="button button-primary" disabled={busy || !orgChanged(draft, saved)}>
				{busy ? "Please wait…" : "Save auto delete"}
			</button>
		</form>
	);
}

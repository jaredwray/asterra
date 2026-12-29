import { PASSKEY_LIMITS } from "@asterra/contracts";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { useToast } from "../../lib/toast.tsx";

const { min, max, default: standard } = PASSKEY_LIMITS.startsPerMinute;

/**
 * Admin › General: the rate limit of passkey sign-ins (`directory.update_sign_in_settings`). Somebody with no account
 * can start a passkey sign-in, so the limit stops a flood from one network.
 */
export function PasskeyLimitCard() {
	const toast = useToast();
	const [saved, setSaved] = useState<number | null>(null);
	const [draft, setDraft] = useState("");
	const [busy, setBusy] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const ids = { heading: useId(), limit: useId(), hint: useId() };

	const show = useCallback((limit: number) => {
		setSaved(limit);
		setDraft(String(limit));
	}, []);

	const load = useCallback(async () => {
		setLoadError(null);
		try {
			show((await api.call("directory.get_sign_in_settings")).passkey_starts_per_minute);
		} catch (caught) {
			setLoadError(errorMessage(caught));
		}
	}, [show]);

	useEffect(() => {
		void load();
	}, [load]);

	async function save(event: FormEvent) {
		event.preventDefault();
		const limit = /^\d+$/.test(draft.trim()) ? Number(draft) : 0;
		if (limit < min || limit > max) return setError(`Enter a whole number from ${min} to ${max}.`);
		setBusy(true);
		setError(null);
		try {
			const change = { passkey_starts_per_minute: limit };
			show((await api.call("directory.update_sign_in_settings", change)).passkey_starts_per_minute);
			toast({ message: "Asterra saved the passkey sign-in limit." });
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<section className="panel">
			{saved === null && !loadError && <p className="panel-card panel-empty">Loading the passkey sign-in limit…</p>}
			{saved === null && loadError && (
				<div role="alert">
					<p className="form-error">{loadError}</p>
					<button type="button" className="button" onClick={() => void load()}>
						Try again
					</button>
				</div>
			)}
			{saved !== null && (
				<form className="panel-card panel-form" onSubmit={save} noValidate aria-labelledby={ids.heading}>
					<h2 id={ids.heading} className="panel-title">
						Passkey sign-in limit
					</h2>
					<p className="field-hint">
						Anyone can open the sign-in page and start a passkey sign-in. This limit stops a flood from one network. A
						person above the limit can wait one minute, or sign in with a password.
					</p>
					<div className="field">
						<label htmlFor={ids.limit} className="field-label">
							Passkey sign-ins per minute from one network
						</label>
						<input
							id={ids.limit}
							className="input"
							type="number"
							inputMode="numeric"
							min={min}
							max={max}
							step="1"
							value={draft}
							onChange={(event) => setDraft(event.target.value)}
							aria-describedby={ids.hint}
							disabled={busy}
						/>
						<p id={ids.hint} className="field-hint">
							From {min} to {max}. The default is {standard}. The people of one office often share one network, so set a
							higher number for a large office. The count is approximate.
						</p>
					</div>
					{error && (
						<p className="form-error" role="alert">
							{error}
						</p>
					)}
					<div className="form-actions">
						<button type="submit" className="button button-primary" disabled={busy || draft.trim() === String(saved)}>
							{busy ? "Please wait…" : "Save the limit"}
						</button>
					</div>
				</form>
			)}
		</section>
	);
}

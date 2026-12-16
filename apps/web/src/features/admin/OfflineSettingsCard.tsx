import type { OfflineSettings } from "@asterra/contracts";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { Icon } from "../../lib/icons.tsx";
import { useToast } from "../../lib/toast.tsx";

/**
 * Admin › General: offline mode (`directory.update_offline_settings`). With "app", each person can turn on offline
 * mode for a workspace on a device in the Asterra app. A browser never keeps a copy. It is off by default.
 */
export function OfflineSettingsCard() {
	const toast = useToast();
	const [saved, setSaved] = useState<OfflineSettings | null>(null);
	const [allowed, setAllowed] = useState(false);
	const [busy, setBusy] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const heading = useId();

	const load = useCallback(async () => {
		setLoadError(null);
		try {
			const settings = await api.call("directory.get_offline_settings");
			setSaved(settings);
			setAllowed(settings.offline === "app");
		} catch (caught) {
			setLoadError(errorMessage(caught));
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	if (saved === null) {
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
					<p className="panel-card panel-empty">Loading the offline setting…</p>
				)}
			</section>
		);
	}

	const on = saved.offline === "app";
	const dirty = allowed !== on;

	async function save(event: FormEvent) {
		event.preventDefault();
		if (!dirty) return;
		setBusy(true);
		setError(null);
		try {
			const next = await api.call("directory.update_offline_settings", { offline: allowed ? "app" : "off" });
			setSaved(next);
			setAllowed(next.offline === "app");
			toast({ message: "The offline setting is saved." });
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<section className="panel">
			<form className="panel-card panel-form" onSubmit={save} noValidate aria-labelledby={heading}>
				<h2 id={heading} className="panel-title">
					Offline mode
				</h2>
				<div className={on ? "notice notice-ok" : "notice notice-warning"} role="status">
					<Icon
						name={on ? "check" : "warning"}
						size={16}
						className={on ? "notice-icon notice-icon-ok" : "notice-icon"}
					/>
					<span>
						{on
							? "People can turn on offline mode in the Asterra app."
							: "Offline mode is off. No device keeps a copy of Asterra."}
					</span>
				</div>
				<label className="check-row">
					<input
						type="checkbox"
						className="checkbox"
						checked={allowed}
						onChange={() => setAllowed(!allowed)}
						disabled={busy}
					/>
					<span>
						Let people use Asterra with no network in the Asterra app
						<span className="check-hint">
							Each person turns it on for each device. The app then keeps the web app and an encrypted copy of some data
							on that device, and opens with no network. The app lock protects the copy. A browser never keeps a copy.
							When you turn it off, each device deletes its copy at its next contact with the server.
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
						{busy ? "Please wait…" : "Save the offline setting"}
					</button>
				</div>
			</form>
		</section>
	);
}

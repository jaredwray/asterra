import { PASSKEY_LIMITS, type Passkey } from "@asterra/contracts";
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { ConfirmDialog } from "../../lib/ConfirmDialog.tsx";
import { Dialog } from "../../lib/Dialog.tsx";
import { fullDate } from "../../lib/format.ts";
import { makePasskey, passkeysAvailable } from "../../lib/passkeys.ts";
import { useToast } from "../../lib/toast.tsx";
import { useSession } from "../auth/session.tsx";

type ListState = { status: "loading" } | { status: "error"; error: string } | { status: "ready"; passkeys: Passkey[] };

/** The passkeys of the caller, or of `principalId` for an owner or an admin. `load` reads them again. */
function usePasskeys(principalId?: string): [ListState, () => Promise<void>] {
	const [state, setState] = useState<ListState>({ status: "loading" });
	const latest = useRef(0);
	const load = useCallback(async () => {
		const run = ++latest.current;
		let next: ListState;
		try {
			const { passkeys } = await api.call("account.list_passkeys", principalId ? { principal_id: principalId } : {});
			next = { status: "ready", passkeys };
		} catch (caught) {
			next = { status: "error", error: errorMessage(caught) };
		}
		// An answer for an earlier person or an earlier read does not replace a newer one.
		if (run === latest.current) setState(next);
	}, [principalId]);
	useEffect(() => {
		setState({ status: "loading" });
		void load();
	}, [load]);
	return [state, load];
}

interface PasskeyListProps {
	state: ListState;
	onReload: () => Promise<void>;
	/** The text for a person with no passkey. */
	empty: string;
	/** The effect of a remove on the sessions, for the question before it. */
	removeNote: string;
}

/** The passkeys with a **Remove** button for each one. */
function PasskeyList({ state, onReload, empty, removeNote }: PasskeyListProps) {
	const toast = useToast();
	const [removing, setRemoving] = useState<Passkey | null>(null);

	if (state.status === "loading") return <p className="panel-note">Loading passkeys…</p>;
	if (state.status === "error") {
		return (
			<div role="alert">
				<p className="form-error">The passkeys did not load. {state.error}</p>
				<button type="button" className="button" onClick={() => void onReload()}>
					Try again
				</button>
			</div>
		);
	}

	async function remove(passkey: Passkey) {
		await api.call("account.remove_passkey", { passkey_id: passkey.id });
		toast({ message: `Passkey ${passkey.name} removed.` });
		await onReload();
	}

	return (
		<>
			{state.passkeys.length === 0 ? (
				<p className="panel-note">{empty}</p>
			) : (
				<ul className="passkey-list">
					{state.passkeys.map((passkey) => (
						<li key={passkey.id} className="passkey-row">
							<div className="setting-action-text">
								<p className="passkey-name">{passkey.name}</p>
								<p className="panel-note">
									Added {fullDate(passkey.created_at)}.{" "}
									{passkey.last_used_at ? `Last used ${fullDate(passkey.last_used_at)}.` : "Not used yet."}
								</p>
							</div>
							<button
								type="button"
								className="button"
								aria-label={`Remove passkey ${passkey.name}`}
								onClick={() => setRemoving(passkey)}
							>
								Remove
							</button>
						</li>
					))}
				</ul>
			)}
			{removing && (
				<ConfirmDialog
					title={`Remove the passkey ${removing.name}?`}
					confirmLabel="Remove"
					danger
					onClose={() => setRemoving(null)}
					onConfirm={() => remove(removing)}
				>
					<p>It cannot sign in to Asterra again. {removeNote}</p>
				</ConfirmDialog>
			)}
		</>
	);
}

/** The passkeys of the signed-in person, and **Add passkey**. */
export function PasskeyCard() {
	const toast = useToast();
	const [state, reload] = usePasskeys();
	const [adding, setAdding] = useState(false);
	const titleId = useId();
	const available = passkeysAvailable();
	const full = state.status === "ready" && state.passkeys.length >= PASSKEY_LIMITS.perPerson;

	return (
		<section className="panel" aria-labelledby={titleId}>
			<header className="panel-heading">
				<h2 id={titleId} className="panel-title">
					Passkeys
				</h2>
				<p className="panel-note">
					Sign in with your fingerprint, your face or the PIN of your device, with no password and no code.
				</p>
			</header>
			<div className="panel-card panel-form">
				<PasskeyList
					state={state}
					onReload={reload}
					empty="You have no passkeys."
					removeNote="Your sessions on other browsers end. Your password stays."
				/>
				{available ? (
					<button
						type="button"
						className="button button-primary"
						onClick={() => setAdding(true)}
						disabled={state.status !== "ready" || full}
					>
						Add passkey
					</button>
				) : (
					<p className="panel-note">To add a passkey, open Asterra in a browser that has passkeys.</p>
				)}
				{full && <p className="panel-note">You have {PASSKEY_LIMITS.perPerson} passkeys, the most possible.</p>}
			</div>
			{adding && (
				<AddPasskeyDialog
					onClose={() => setAdding(false)}
					onAdded={(passkey) => {
						setAdding(false);
						toast({ message: `Passkey ${passkey.name} added.` });
						void reload();
					}}
				/>
			)}
		</section>
	);
}

/**
 * Asks for a name and the current password, and then the browser makes the passkey. The server checks the password
 * first, so a wrong password leaves no passkey on the device.
 */
function AddPasskeyDialog({ onClose, onAdded }: { onClose: () => void; onAdded: (passkey: Passkey) => void }) {
	const { whoami } = useSession();
	const needsPassword = whoami.sign_in?.password_set !== false;
	const [name, setName] = useState("");
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const ids = { name: useId(), nameHint: useId(), password: useId() };

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!name.trim()) return setError("Enter a name for the passkey.");
		if (needsPassword && !password) return setError("Enter your current password.");
		setBusy(true);
		setError(null);
		try {
			const options = await api.call(
				"account.create_passkey_options",
				needsPassword ? { current_password: password } : {},
			);
			const made = await makePasskey(options);
			if (!made) {
				setError("No passkey was made. Try again.");
				return;
			}
			const { passkey } = await api.call("account.add_passkey", { name: name.trim(), ...made });
			onAdded(passkey);
		} catch (caught) {
			setError(errorMessage(caught));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Dialog title="Add passkey" onClose={() => !busy && onClose()} className="dialog-small">
			<form onSubmit={submit} noValidate>
				<div className="dialog-body passkey-fields">
					<div className="field">
						<label htmlFor={ids.name} className="field-label">
							Name
						</label>
						<input
							id={ids.name}
							className="input"
							type="text"
							autoComplete="off"
							maxLength={PASSKEY_LIMITS.nameChars}
							placeholder="Work laptop"
							value={name}
							onChange={(event) => setName(event.target.value)}
							aria-describedby={ids.nameHint}
							disabled={busy}
							data-autofocus
						/>
						<p id={ids.nameHint} className="field-hint">
							The device or the password manager that keeps the passkey.
						</p>
					</div>
					{needsPassword && (
						<div className="field">
							<label htmlFor={ids.password} className="field-label">
								Current password
							</label>
							<input
								id={ids.password}
								className="input"
								type="password"
								autoComplete="current-password"
								value={password}
								onChange={(event) => setPassword(event.target.value)}
								disabled={busy}
							/>
						</div>
					)}
					{error && (
						<p className="form-error" role="alert">
							{error}
						</p>
					)}
				</div>
				<div className="dialog-actions">
					<button type="button" className="button" onClick={onClose} disabled={busy}>
						Cancel
					</button>
					<button type="submit" className="button button-primary" disabled={busy}>
						{busy ? "Waiting for your device…" : "Continue"}
					</button>
				</div>
			</form>
		</Dialog>
	);
}

/** The passkeys of a different person, for an owner or an admin: a lost device must not sign in. */
export function MemberPasskeys({ principalId }: { principalId: string }) {
	const [state, reload] = usePasskeys(principalId);
	return (
		<PasskeyList
			state={state}
			onReload={reload}
			empty="No passkeys."
			removeNote="Each session of the person ends. Their password stays."
		/>
	);
}

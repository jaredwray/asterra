import { VERSION_LIMITS } from "@asterra/contracts";
import { type FormEvent, useId, useState } from "react";
import { errorMessage } from "../../lib/api.ts";
import { Dialog } from "../../lib/Dialog.tsx";

interface VersionNameDialogProps {
	title: string;
	/** What the name does, for the person who gives it. */
	children: string;
	initial: string;
	/** Sends the name. The dialog stays open and shows the error if it throws. */
	onSubmit: (name: string) => Promise<void>;
	onClose: () => void;
}

/** The dialog with the name of a version: for the current content, and for an older version. */
export function VersionNameDialog({ title, children, initial, onSubmit, onClose }: VersionNameDialogProps) {
	const [name, setName] = useState(initial);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const id = useId();

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const trimmed = name.trim();
		if (!trimmed) {
			setError("Enter a name.");
			return;
		}
		setBusy(true);
		setError(null);
		try {
			await onSubmit(trimmed);
			onClose();
		} catch (caught) {
			setError(errorMessage(caught));
			setBusy(false);
		}
	}

	return (
		<Dialog title={title} onClose={() => !busy && onClose()} className="dialog-small">
			<form onSubmit={submit} noValidate>
				<div className="dialog-body">
					<label htmlFor={id} className="field-label">
						Name
					</label>
					<input
						id={id}
						className="input"
						value={name}
						maxLength={VERSION_LIMITS.nameChars}
						autoComplete="off"
						onChange={(event) => setName(event.target.value)}
						onFocus={(event) => event.currentTarget.select()}
						aria-invalid={error ? true : undefined}
						aria-describedby={error ? `${id}-error` : `${id}-help`}
						data-autofocus
					/>
					<p id={`${id}-help`} className="field-hint">
						{children}
					</p>
					{error && (
						<p id={`${id}-error`} className="form-error" role="alert">
							{error}
						</p>
					)}
				</div>
				<div className="dialog-actions">
					<button type="button" className="button" onClick={onClose} disabled={busy}>
						Cancel
					</button>
					<button type="submit" className="button button-primary" disabled={busy}>
						{busy ? "Saving…" : "Save name"}
					</button>
				</div>
			</form>
		</Dialog>
	);
}

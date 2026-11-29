import { Icon } from "../../lib/icons.tsx";

interface SavedSecretProps {
	/** The hint below the field, for example "A token is saved. Asterra never shows it again." */
	savedText: string;
	/** True when the secret goes at the next save. */
	removing: boolean;
	/** The text in the field while the secret goes at the next save. */
	removingText: string;
	/** The text of the button that keeps the secret. */
	keepLabel: string;
	/** The accessible name of Replace. It names the secret. */
	replaceLabel: string;
	/** The accessible name of Remove. It names each value that goes. */
	removeLabel: string;
	disabled?: boolean;
	onReplace(): void;
	onRemove(): void;
	onKeep(): void;
}

/**
 * A saved secret, in place of its field. The server never sends a saved secret, so the field shows a lock and
 * dots, with Replace and Remove at its right. The caller shows the field for a new secret after Replace.
 */
export function SavedSecret({
	savedText,
	removing,
	removingText,
	keepLabel,
	replaceLabel,
	removeLabel,
	disabled,
	onReplace,
	onRemove,
	onKeep,
}: SavedSecretProps) {
	if (removing) {
		return (
			<div className="saved-secret saved-secret-removing">
				<span className="saved-secret-text">{removingText}</span>
				<button type="button" className="button button-small" onClick={onKeep} disabled={disabled}>
					{keepLabel}
				</button>
			</div>
		);
	}
	return (
		<>
			<div className="saved-secret">
				<span className="saved-secret-text">
					<Icon name="lock" size={16} />
					<span className="saved-secret-dots" aria-hidden="true">
						••••••••••••
					</span>
				</span>
				<button
					type="button"
					className="button button-small"
					aria-label={replaceLabel}
					onClick={onReplace}
					disabled={disabled}
				>
					Replace
				</button>
				<button
					type="button"
					className="button button-small"
					aria-label={removeLabel}
					onClick={onRemove}
					disabled={disabled}
				>
					Remove
				</button>
			</div>
			<p className="field-hint saved-secret-hint">{savedText}</p>
		</>
	);
}

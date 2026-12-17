import { syncedText } from "./OfflineBanner.tsx";

/**
 * The mark of an answer from the saved data of offline mode, with the time that the app saved it. Nothing for an
 * answer of the server.
 */
export function SavedMark({ at }: { at: number | null }) {
	if (at === null) return null;
	return (
		<span className="saved-mark" role="note">
			Saved · {syncedText(at)}
		</span>
	);
}

/** The saved mark in a row of its own, under the toolbar of a page. */
export function SavedRow({ at }: { at: number | null }) {
	if (at === null) return null;
	return (
		<div className="saved-row">
			<SavedMark at={at} />
		</div>
	);
}

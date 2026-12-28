import { Icon } from "../../lib/icons.tsx";
import { useToast } from "../../lib/toast.tsx";

/** The characters of the removed text that the notice shows. **Copy text** copies all of it. */
const SHOWN_CHARS = 200;

/** The notice about text of this person that a change of somebody else removed. No version of the doc has that text. */
export function RemovedText({ text, onClose }: { text: string; onClose: () => void }) {
	const toast = useToast();
	const chars = Array.from(text);
	const shown = chars.length > SHOWN_CHARS ? `${chars.slice(0, SHOWN_CHARS).join("")}…` : text;

	async function copy() {
		try {
			await navigator.clipboard.writeText(text);
			toast({ message: "The text is copied." });
		} catch {
			toast({ message: "The browser did not copy the text. Select it and copy it.", tone: "error" });
		}
	}

	return (
		<div className="doc-notice doc-notice-warning" role="alert">
			<Icon name="warning" />
			<p>
				Somebody changed the part of the doc that you typed in. This text of yours is not in the doc now:{" "}
				<q className="doc-removed-text">{shown}</q>
			</p>
			<button type="button" className="button" onClick={() => void copy()}>
				Copy text
			</button>
			<button type="button" className="button" onClick={onClose}>
				Close
			</button>
		</div>
	);
}

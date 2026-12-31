import type { CommentThread, Suggestion } from "@asterra/contracts";
import { useState } from "react";
import { quoteText } from "./commentsModel.ts";

/** The change that a thread suggests: the old text, and the new text after it. */
export function SuggestedChange({ thread, replace }: { thread: CommentThread; replace: string }) {
	return (
		<p className="suggestion-change">
			<span className="visually-hidden">Old text: </span>
			<del>{quoteText(thread)}</del>
			{replace !== "" && (
				<>
					<span className="visually-hidden">. New text: </span>
					<ins>{replace}</ins>
				</>
			)}
		</p>
	);
}

interface SuggestionEndProps {
	thread: CommentThread;
	suggestion: Suggestion;
	/** True when the text of the doc is not the text that the suggestion replaces. */
	stale: boolean;
	/** False for a person that cannot change the doc. */
	canAccept: boolean;
	canReject: boolean;
	onEnd: (result: "accept" | "reject") => Promise<void>;
}

/** The buttons that end a suggestion, or who ended it. */
export function SuggestionEnd({ thread, suggestion, stale, canAccept, canReject, onEnd }: SuggestionEndProps) {
	const [busy, setBusy] = useState(false);

	async function end(kind: "accept" | "reject") {
		setBusy(true);
		await onEnd(kind);
		setBusy(false);
	}

	if (suggestion.result !== null) {
		return (
			<p className="comment-about">
				{suggestion.result === "accepted" ? "Accepted" : "Rejected"} by {thread.state_by?.display_name ?? "somebody"}
			</p>
		);
	}
	return (
		<>
			{stale && <p className="comment-about">Somebody changed this text, so nobody can accept the suggestion now.</p>}
			{(canAccept || canReject) && (
				<div className="suggestion-actions">
					{canAccept && (
						<button
							type="button"
							className="button button-small button-primary"
							disabled={busy || stale}
							onClick={() => void end("accept")}
						>
							Accept
						</button>
					)}
					{canReject && (
						<button type="button" className="button button-small" disabled={busy} onClick={() => void end("reject")}>
							Reject
						</button>
					)}
				</div>
			)}
		</>
	);
}

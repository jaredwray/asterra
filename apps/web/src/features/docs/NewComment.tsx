import { COMMENT_LIMITS } from "@asterra/contracts";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { CommentBox } from "./CommentBox.tsx";

/** The text of a new comment. */
export interface CommentDraft {
	quote: string;
	/** True when a suggestion can replace the text: it is in one block, is not too long, and has no image. */
	canSuggest: boolean;
}

interface NewCommentProps {
	/** Null for a comment about the full doc. */
	draft: CommentDraft | null;
	ownId: string;
	/** `replace` is the new text of a suggestion, or null for a comment. */
	onCreate: (text: string, replace: string | null) => Promise<void>;
	onCancel: () => void;
}

/** The box for a new comment, with a switch for a suggestion of a new text. */
export function NewComment({ draft, ownId, onCreate, onCancel }: NewCommentProps) {
	const [suggests, setSuggests] = useState(false);
	const [replace, setReplace] = useState(draft?.quote ?? "");
	const fieldRef = useRef<HTMLTextAreaElement>(null);
	const id = useId();

	useEffect(() => {
		if (suggests) fieldRef.current?.focus();
	}, [suggests]);

	function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
		if (event.nativeEvent.isComposing || event.keyCode === 229) return;
		if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
			event.preventDefault();
			event.currentTarget.form?.requestSubmit();
		} else if (event.key === "Escape") {
			// The panel closes with Escape too. This key was for the box.
			event.stopPropagation();
			onCancel();
		}
	}

	return (
		<section className="comment-thread comment-thread-active" aria-label="New comment">
			<p className={draft === null ? "comment-about" : "comment-quote"}>{draft?.quote ?? "About the full doc"}</p>
			<CommentBox
				label={suggests ? "Why (optional)" : "Your comment"}
				placeholder={suggests ? "Why (optional). Type @ to mention somebody." : undefined}
				submitLabel={suggests ? "Suggest" : "Comment"}
				optional={suggests}
				disabled={suggests && replace === draft?.quote}
				ownId={ownId}
				onSubmit={(text) => onCreate(text, suggests ? replace : null)}
				onCancel={onCancel}
			>
				{draft?.canSuggest && (
					<fieldset className="comments-tabs comment-kind">
						<legend className="visually-hidden">Kind of comment</legend>
						<button type="button" className="comments-tab" aria-pressed={!suggests} onClick={() => setSuggests(false)}>
							Comment
						</button>
						<button type="button" className="comments-tab" aria-pressed={suggests} onClick={() => setSuggests(true)}>
							Suggest a change
						</button>
					</fieldset>
				)}
				{suggests && (
					<div className="field">
						<label htmlFor={id} className="field-label">
							New text
						</label>
						<textarea
							ref={fieldRef}
							id={id}
							className="input textarea"
							aria-describedby={`${id}-hint`}
							rows={3}
							maxLength={COMMENT_LIMITS.textChars}
							value={replace}
							onChange={(event) => setReplace(event.target.value)}
							onKeyDown={onKeyDown}
						/>
						<p id={`${id}-hint`} className="field-hint">
							{replace === ""
								? "An empty text deletes the selected text."
								: "The doc changes when an editor accepts it."}
						</p>
					</div>
				)}
			</CommentBox>
		</section>
	);
}

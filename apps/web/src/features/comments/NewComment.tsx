import { COMMENT_LIMITS } from "@asterra/contracts";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { CommentBox } from "./CommentBox.tsx";

/** What a new comment is about: a text of a doc, or a cell of a sheet. */
export interface CommentDraft {
	/** The text, or the name of the cell. */
	quote: string;
	/** True when a suggestion can replace the text: it is in one block, is not too long, and has no image. */
	canSuggest: boolean;
}

export interface NewCommentInput {
	text: string;
	/** The new text of a suggestion, or null for a comment. */
	replace: string | null;
	/** True for a comment about the full sheet, when the draft has a cell. */
	full: boolean;
}

interface NewCommentProps {
	kind: "doc" | "sheet";
	/** Null for a comment about the full doc. */
	draft: CommentDraft | null;
	ownId: string;
	onCreate: (input: NewCommentInput) => Promise<void>;
	onCancel: () => void;
}

/**
 * The box for a new comment. In a doc, a switch makes it a suggestion of a new text. In a sheet, a cell always has the
 * selection, so a switch makes it a comment about the full sheet.
 */
export function NewComment({ kind, draft, ownId, onCreate, onCancel }: NewCommentProps) {
	const [suggests, setSuggests] = useState(false);
	const [full, setFull] = useState(false);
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
			{draft === null || full ? (
				<p className="comment-about">About the full {kind}</p>
			) : (
				<p className="comment-quote">{draft.quote}</p>
			)}
			<CommentBox
				label={suggests ? "Why (optional)" : "Your comment"}
				placeholder={suggests ? "Why (optional). Type @ to mention somebody." : undefined}
				submitLabel={suggests ? "Suggest" : "Comment"}
				optional={suggests}
				disabled={suggests && replace === draft?.quote}
				ownId={ownId}
				onSubmit={(text) => onCreate({ text, replace: suggests ? replace : null, full })}
				onCancel={onCancel}
			>
				{draft?.canSuggest && (
					<Choice
						legend="Kind of comment"
						options={["Comment", "Suggest a change"]}
						second={suggests}
						onChange={setSuggests}
					/>
				)}
				{kind === "sheet" && draft !== null && (
					<Choice
						legend="What the comment is about"
						options={["This cell", "Full sheet"]}
						second={full}
						onChange={setFull}
					/>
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

interface ChoiceProps {
	legend: string;
	options: readonly [string, string];
	/** True when the second option is the choice. */
	second: boolean;
	onChange: (second: boolean) => void;
}

function Choice({ legend, options, second, onChange }: ChoiceProps) {
	return (
		<fieldset className="comments-tabs comment-kind">
			<legend className="visually-hidden">{legend}</legend>
			{options.map((option, index) => (
				<button
					key={option}
					type="button"
					className="comments-tab"
					aria-pressed={second === (index === 1)}
					onClick={() => onChange(index === 1)}
				>
					{option}
				</button>
			))}
		</fieldset>
	);
}

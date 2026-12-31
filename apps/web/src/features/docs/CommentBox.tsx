import { COMMENT_LIMITS } from "@asterra/contracts";
import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { errorMessage } from "../../lib/api.ts";
import { initials, plural } from "../../lib/format.ts";
import { isAutomated, kindTag } from "../../lib/principalKind.ts";
import "../chat/mentions.css";
import { useMentionSearch } from "../chat/data.ts";
import {
	insertMention,
	liveMention,
	type MentionToken,
	mentionAt,
	mentionKeyAction,
	rankMentions,
} from "../chat/mentions.ts";

interface CommentBoxProps {
	/** The accessible name of the text field. */
	label: string;
	submitLabel: string;
	/** The text of a comment that the person changes. */
	initial?: string;
	placeholder?: string | undefined;
	/** True when the person can send the box without a text. */
	optional?: boolean;
	/** True while the fields in `children` have nothing to send. */
	disabled?: boolean;
	/** More fields, above the text. */
	children?: ReactNode;
	ownId: string;
	/** Sends the text. The box keeps the text and shows the error if it throws. */
	onSubmit: (text: string) => Promise<void>;
	/** The server has the text. The box does not call it after a cancel, because a new box can be open then. */
	onSent?: () => void;
	onCancel: () => void;
}

const MAC = /Mac|iPhone|iPad/.test(navigator.userAgent);

/**
 * The box for the text of a comment. A typed "@" opens a list of people and agents, with the keys of the list in Chat:
 * the arrow keys move, Enter and Tab take an entry, and Escape closes the list. Enter makes a new line, and
 * Ctrl+Enter sends.
 */
export function CommentBox({
	label,
	submitLabel,
	initial = "",
	placeholder = "Write a comment. Type @ to mention somebody.",
	optional = false,
	disabled = false,
	children,
	ownId,
	onSubmit,
	onSent,
	onCancel,
}: CommentBoxProps) {
	const [text, setText] = useState(initial);
	const [token, setToken] = useState<MentionToken | null>(null);
	const [active, setActive] = useState(0);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const fieldRef = useRef<HTMLTextAreaElement>(null);
	/** The place of the cursor after an entry of the list replaced the typed text. */
	const caretRef = useRef<number | null>(null);
	const shownRef = useRef(false);
	const baseId = useId();
	const ready = !busy && !disabled && (optional || text.trim() !== "");
	const typed = liveMention(text, token);
	const { found } = useMentionSearch(typed ? typed.query : null);
	const suggestions = typed
		? rankMentions(
				found.map((person) => ({ person, handle: person.handle })),
				typed.query,
				{ memberIds: new Set(), ownId },
			)
		: [];
	const open = suggestions.length > 0;
	const selected = Math.min(active, suggestions.length - 1);
	const option = suggestions[selected];

	useEffect(() => {
		const field = fieldRef.current;
		if (!field) return;
		field.focus();
		field.setSelectionRange(field.value.length, field.value.length);
	}, []);

	useEffect(() => {
		shownRef.current = true;
		return () => {
			shownRef.current = false;
		};
	}, []);

	useEffect(() => {
		if (caretRef.current === null) return;
		fieldRef.current?.setSelectionRange(caretRef.current, caretRef.current);
		caretRef.current = null;
	});

	function take(index: number) {
		const suggestion = suggestions[index];
		if (!typed || !suggestion) return;
		const next = insertMention(text, typed, suggestion.handle);
		caretRef.current = next.caret;
		setText(next.value);
		setToken(null);
	}

	async function submit(event?: FormEvent) {
		event?.preventDefault();
		if (!ready) return;
		setBusy(true);
		setError(null);
		try {
			await onSubmit(text.trim());
			if (shownRef.current) onSent?.();
		} catch (caught) {
			setError(errorMessage(caught));
			setBusy(false);
			fieldRef.current?.focus();
		}
	}

	function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
		const composing = event.nativeEvent.isComposing || event.keyCode === 229;
		if (!composing && event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
			event.preventDefault();
			void submit();
			return;
		}
		const list = { open, active: selected, count: suggestions.length };
		const action = mentionKeyAction(event.key, event.shiftKey, composing, list);
		if (action.kind !== "none") event.preventDefault();
		if (action.kind === "select") setActive(action.index);
		else if (action.kind === "take") take(action.index);
		else if (action.kind === "close") setToken(null);
		else if (event.key === "Escape" && !composing) onCancel();
		// The panel closes with Escape too. This key was for the list or for the box.
		if (event.key === "Escape") event.stopPropagation();
	}

	return (
		<form className="comment-box" onSubmit={(event) => void submit(event)}>
			{children}
			<div className="comment-box-field">
				<textarea
					ref={fieldRef}
					className="input textarea"
					aria-label={label}
					aria-autocomplete="list"
					aria-controls={open ? `${baseId}-list` : undefined}
					aria-activedescendant={open ? `${baseId}-${selected}` : undefined}
					aria-invalid={error ? true : undefined}
					aria-describedby={error ? `${baseId}-error` : undefined}
					placeholder={placeholder}
					rows={3}
					maxLength={COMMENT_LIMITS.textChars}
					value={text}
					onChange={(event) => {
						setText(event.target.value);
						setToken(mentionAt(event.target.value, event.target.selectionStart));
						setActive(0);
					}}
					onKeyDown={onKeyDown}
					onBlur={() => setToken(null)}
				/>
				<span className="visually-hidden" role="status">
					{option &&
						`${plural(suggestions.length, "suggestion")}. ${option.person.display_name}, @${option.handle}. Press Enter to take it.`}
				</span>
				{open && (
					<div
						id={`${baseId}-list`}
						role="listbox"
						aria-label="People and agents to mention"
						className="mention-list comment-mention-list"
					>
						{suggestions.map(({ person, handle }, index) => (
							// The field has the focus and the keys. A pointer selects and takes an entry.
							// biome-ignore lint/a11y/useKeyWithClickEvents: the keys go to the field, as the ARIA pattern of a list asks.
							<div
								key={person.id}
								id={`${baseId}-${index}`}
								role="option"
								tabIndex={-1}
								aria-selected={index === selected}
								className="mention-option"
								onMouseDown={(event) => event.preventDefault()}
								onMouseMove={() => setActive(index)}
								onClick={() => take(index)}
							>
								<span
									className={isAutomated(person.kind) ? "mention-avatar mention-avatar-agent" : "mention-avatar"}
									aria-hidden="true"
								>
									{initials(person.display_name)}
								</span>
								<span className="mention-name">{person.display_name}</span>
								{isAutomated(person.kind) && <span className="kind kind-agent">{kindTag(person.kind)}</span>}
								<span className="mention-handle">@{handle}</span>
							</div>
						))}
					</div>
				)}
			</div>
			{error && (
				<p id={`${baseId}-error`} className="field-error" role="alert">
					{error}
				</p>
			)}
			<div className="comment-box-actions">
				<button type="button" className="button button-small" onClick={onCancel}>
					Cancel
				</button>
				<button
					type="submit"
					className="button button-small button-primary"
					disabled={!ready}
					title={`${submitLabel} (${MAC ? "⌘" : "Ctrl+"}Enter)`}
				>
					{busy ? "Sending…" : submitLabel}
				</button>
			</div>
		</form>
	);
}

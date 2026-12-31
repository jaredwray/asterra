import "prosemirror-view/style/prosemirror.css";
import type { ChatBody } from "@asterra/contracts";
import { baseKeymap, toggleMark } from "prosemirror-commands";
import { history } from "prosemirror-history";
import { inputRules } from "prosemirror-inputrules";
import { keymap } from "prosemirror-keymap";
import type { Slice } from "prosemirror-model";
import { type Command, EditorState } from "prosemirror-state";
import { Decoration, DecorationSet, EditorView } from "prosemirror-view";
import {
	type ReactNode,
	type Ref,
	useEffect,
	useId,
	useImperativeHandle,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { initials, plural } from "../../lib/format.ts";
import { isAutomated, kindTag } from "../../lib/principalKind.ts";
import { FormatToolbar, LinkDialog, placeholderPlugin, shortcut, type Tool } from "../mail/RichTextEditor.tsx";
import { isMarkActive, type LinkTarget } from "../mail/richTextCommands.ts";
import { pasteTakesFiles } from "./attachments.ts";
import {
	composerKeys,
	insertTypedEmoji,
	insertTypedGroupMention,
	insertTypedMention,
	isCodeBlockActive,
	markdownRules,
	rich,
	textMentions,
	toggleCodeBlock,
	typedEmoji,
	typedHandles,
	typedMention,
} from "./composerCommands.ts";
import { bodyToDoc, chatSchema, docToBody, plainTextSlice } from "./composerSchema.ts";
import { useMentionSearch } from "./data.ts";
import "./mentions.css";
import { emojiCode, emojiSuggestions } from "./emoji.ts";
import {
	groupSuggestions,
	type MentionContext,
	mentionKeyAction,
	rankMentions,
	typedMentionCandidates,
} from "./mentions.ts";
import { useWantPeople } from "./usePeople.ts";

// Security rules for the box, as for the mail editor:
// - The editor DOM holds only the nodes and marks of the schema in composerSchema.ts. ProseMirror
//   parses pasted and dropped HTML in a detached document, which loads nothing and runs nothing, and
//   keeps only what the parse rules of the schema accept.
// - Each link is http, https or mailto (safeHref), from the parse rules or from the link dialog.
// - The app writes no HTML into the page. The editor makes its DOM with createElement.

/** The wait after the last change of the text before the box asks for the principals of its handles, in ms. */
const TYPED_HANDLES_MS = 300;

const MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);
const { marks, nodes } = chatSchema;

const TOOLS: readonly Tool[] = [
	{
		name: "Bold",
		icon: "bold",
		...shortcut("B"),
		run: toggleMark(marks.strong),
		pressed: (s) => isMarkActive(s, marks.strong),
	},
	{
		name: "Italic",
		icon: "italic",
		...shortcut("I"),
		run: toggleMark(marks.em),
		pressed: (s) => isMarkActive(s, marks.em),
	},
	{
		name: "Strikethrough",
		icon: "strikethrough",
		...shortcut("X", true),
		run: toggleMark(marks.strike),
		pressed: (s) => isMarkActive(s, marks.strike),
	},
	{
		name: "Code",
		icon: "code",
		...shortcut("E"),
		run: toggleMark(marks.code),
		pressed: (s) => isMarkActive(s, marks.code),
	},
	{ name: "Link", icon: "link", ...shortcut("K"), run: "link", groupStart: true },
	{
		name: "Bulleted list",
		icon: "listBulleted",
		...shortcut("8", true),
		run: rich.toggleList(nodes.bullet_list),
		pressed: (s) => rich.listTypeAt(s) === nodes.bullet_list,
		groupStart: true,
	},
	{
		name: "Numbered list",
		icon: "listNumbered",
		...shortcut("7", true),
		run: rich.toggleList(nodes.ordered_list),
		pressed: (s) => rich.listTypeAt(s) === nodes.ordered_list,
	},
	{ name: "Quote", icon: "quote", ...shortcut("9", true), run: rich.toggleQuote, pressed: rich.isQuoteActive },
	{
		name: "Code block",
		icon: "codeBlock",
		keys: MAC ? "Meta+Alt+C" : "Control+Alt+C",
		hint: MAC ? "⌥⌘C" : "Ctrl+Alt+C",
		run: toggleCodeBlock,
		pressed: isCodeBlockActive,
	},
];

export interface ChatComposerHandle {
	/** Empties the box. */
	clear(): void;
	focus(): void;
}

interface ChatComposerProps {
	ref?: Ref<ChatComposerHandle>;
	/** The id of the editable element. */
	id: string;
	/** The accessible name of the box. */
	label: string;
	placeholder: string;
	/** The body in the box when it opens: a draft, or the message of an edit. */
	initial: ChatBody | null;
	/** Gets the body after each change, or null when the box has no text. */
	onChange: (body: ChatBody | null) => void;
	/** Enter: send the message, or save the edit. */
	onSubmit: () => void;
	/** Escape, when no list is open. */
	onCancel?: () => void;
	mentions: MentionContext;
	/**
	 * Where the list of a mention opens: above the box and over the page (the box for a new message),
	 * or under the box and in the flow of the page (the edit box of a message).
	 */
	placement: "above" | "below";
	autofocus?: boolean;
	className?: string;
	/** More controls at the end of the bar under the text, such as the send button. */
	children?: ReactNode;
	/** The chips of the files of the message, between the text and the bar. */
	files?: ReactNode;
	/**
	 * Gets the files of a paste (`pasteTakesFiles`). Without it, the box takes no file. A paste with text
	 * and files keeps the text: an office app puts a picture of the copied text on the clipboard too.
	 */
	onFiles?: (files: File[]) => void;
}

/** True when a slice has text. */
function hasText(slice: Slice): boolean {
	let found = false;
	slice.content.descendants((node) => {
		if (node.isText) found = true;
		return !found;
	});
	return found;
}

/**
 * The box for the text of a message, on ProseMirror. It has a formatting toolbar, Markdown shortcuts,
 * and suggestions while the person types a mention. Enter sends, and Shift+Enter makes a new line.
 * While the list of a mention is open, the arrow keys move in it, Enter and Tab take the selected
 * suggestion, and Escape closes it.
 */
export function ChatComposer({
	ref,
	id,
	label,
	placeholder,
	initial,
	onChange,
	onSubmit,
	onCancel,
	mentions,
	placement,
	autofocus = false,
	className,
	children,
	files,
	onFiles,
}: ChatComposerProps) {
	const mountRef = useRef<HTMLDivElement>(null);
	const viewRef = useRef<EditorView | null>(null);
	const listId = useId();
	const [linkTarget, setLinkTarget] = useState<LinkTarget | null>(null);
	const [refocus, setRefocus] = useState(0);
	// The callbacks of the newest render, for the keys and the changes of the view.
	const callbacks = useRef({ onChange, onSubmit, onCancel, onFiles });
	useEffect(() => {
		callbacks.current = { onChange, onSubmit, onCancel, onFiles };
	});

	// The first props make the view once. Later changes to them do not make a new view.
	const [config] = useState(() => ({ id, label, placeholder, autofocus }));
	const [initialState] = useState(() =>
		EditorState.create({
			doc: bodyToDoc(initial),
			plugins: [
				history(),
				inputRules({ rules: [...markdownRules] }),
				keymap(
					composerKeys(
						() => {
							callbacks.current.onSubmit();
							return true;
						},
						(state) => {
							setLinkTarget(rich.linkTargetAt(state));
							return true;
						},
					),
				),
				keymap(baseKeymap),
				placeholderPlugin(placeholder),
			],
		}),
	);
	const [editorState, setEditorState] = useState(initialState);
	// The newest state. React runs an effect twice in development, and the second view starts from it.
	const stateRef = useRef(initialState);

	// The list for the mention or the emoji code at the caret. A change of the text opens it, and a
	// caret that leaves the mention or the code, Escape and a blur close it.
	const [listOpen, setListOpen] = useState(false);
	const [selected, setSelected] = useState<{ query: string; index: number } | null>(null);
	const typed = listOpen ? typedMention(editorState) : null;
	const typedCode = listOpen && !typed ? typedEmoji(editorState) : null;
	const { directory, memberIds, ownId } = mentions;
	// A typed mention asks the server (`useMentionSearch`), so the list reads a bounded page for each query,
	// also for "@" alone. The members of the room join that page, with the handles that the room asked for.
	const search = useMentionSearch(typed ? typed.query : null);
	const suggestions = typed
		? rankMentions(typedMentionCandidates(directory, memberIds, search.found), typed.query, { memberIds, ownId })
		: [];
	// The groups come after the people, so the list keeps their place for one typed name.
	const groups = typed ? groupSuggestions(typed.query, mentions.groups) : [];
	const emojiChoices = typedCode ? emojiSuggestions(typedCode.query) : [];
	const count = suggestions.length + groups.length + emojiChoices.length;
	const open = count > 0;
	// A typed mention whose list did not come yet: a plain Enter waits for it, so it takes the best suggestion
	// of the new list, not a suggestion of an older list, and does not send the text of the half mention.
	const waiting = typed !== null && search.pending;
	/** The typed mention of a plain Enter that waits for its list, or null. */
	const deferredEnter = useRef<string | null>(null);
	// The selected item, for one typed text. "@" or ":" comes first, so a mention and a code differ.
	const query = typed ? `@${typed.query}` : typedCode ? `:${typedCode.query}` : "";
	const active = selected && selected.query === query ? Math.min(selected.index, count - 1) : 0;
	const optionId = (index: number) => `${listId}-${index}`;

	function choose(index: number) {
		const view = viewRef.current;
		setListOpen(false);
		if (!view) return;
		const person = suggestions[index];
		const group = groups[index - suggestions.length];
		const emoji = emojiChoices[index];
		const tr = person
			? insertTypedMention(view.state, { id: person.person.id, handle: person.handle })
			: group
				? insertTypedGroupMention(view.state, group)
				: emoji
					? insertTypedEmoji(view.state, emoji.emoji)
					: null;
		if (tr) view.dispatch(tr);
	}

	// The keys of the list, for the handler of the view, which the first render makes.
	const list = useRef({ open, active, count, query, waiting, choose: (_index: number) => {} });
	list.current = { open, active, count, query, waiting, choose };

	// A plain Enter that waited for the list of its mention runs when the list comes: it takes the best
	// suggestion of the new list, or sends when the list has none, as Enter does without a list. A change of
	// the typed mention during the wait drops it.
	useEffect(() => {
		const deferred = deferredEnter.current;
		if (deferred === null || waiting) return;
		deferredEnter.current = null;
		const current = list.current;
		if (current.query !== deferred) return;
		if (current.open) current.choose(current.active);
		else callbacks.current.onSubmit();
	}, [waiting]);

	// A layout effect makes the view before a dialog or a page looks for its focus.
	useLayoutEffect(() => {
		const mount = mountRef.current;
		if (!mount) return;
		const view: EditorView = new EditorView(mount, {
			state: stateRef.current,
			attributes: {
				id: config.id,
				class: "chat-composer-text",
				role: "textbox",
				"aria-multiline": "true",
				"aria-label": config.label,
				"aria-placeholder": config.placeholder,
				"aria-autocomplete": "list",
				spellcheck: "true",
			},
			clipboardTextParser: (text, $context) => plainTextSlice(text, $context.marks()),
			handlePaste(_view, event, slice) {
				// A copy of one picture has its bytes and, often, HTML with its address. The schema has no
				// picture, so the slice has no text, and the bytes go to the files of the message. The rule is
				// `pasteTakesFiles`.
				const take = callbacks.current.onFiles;
				const data = event.clipboardData;
				const pasted = [...(data?.files ?? [])];
				const files = pasteTakesFiles({
					names: pasted.map((file) => file.name),
					text: data?.getData("text/plain") ?? "",
					html: data?.types.includes("text/html") ?? false,
					parsedText: hasText(slice),
				});
				if (take && files) {
					take(pasted);
					return true;
				}
				// A paste with nothing to parse (only an image, for example) would go to the fallback of
				// ProseMirror, which lets the browser paste into a live element. Nothing can be inserted, so stop it.
				return slice.content.size === 0;
			},
			// A drop of files goes to the drop zone of the box (`useFileDrop`), not into the text. The event
			// still goes up to the window, where the zone takes the files.
			handleDrop: (_view, event) => (event.dataTransfer?.files.length ?? 0) > 0,
			handleKeyDown(_view, event) {
				// Safari gives the key that ends a text composition the code 229, without `isComposing`.
				const composing = event.isComposing || event.keyCode === 229;
				const current = list.current;
				// Ctrl+Enter (⌘Enter) always sends, also while the list is open.
				const sends = event.key === "Enter" && (event.ctrlKey || event.metaKey);
				if (!sends && !composing && event.key === "Enter" && !event.shiftKey && current.waiting) {
					deferredEnter.current = current.query;
					return true;
				}
				const action = sends
					? ({ kind: "none" } as const)
					: mentionKeyAction(event.key, event.shiftKey, composing, current);
				if (action.kind === "select") setSelected({ query: current.query, index: action.index });
				else if (action.kind === "take") current.choose(action.index);
				else if (action.kind === "close") setListOpen(false);
				else if (event.key === "Escape" && !composing && callbacks.current.onCancel) {
					callbacks.current.onCancel();
					return true;
				}
				// ProseMirror sends no key of a text composition here. If one comes, the input method has
				// it, so the keys of the box (Enter sends) do not run.
				return composing || action.kind !== "none";
			},
			handleDOMEvents: {
				blur: () => {
					setListOpen(false);
					return false;
				},
			},
			dispatchTransaction(tr) {
				const next = view.state.apply(tr);
				view.updateState(next);
				stateRef.current = next;
				setEditorState(next);
				if (tr.docChanged) {
					// A change of the text opens the list for the mention or the emoji code at the caret.
					setListOpen(typedMention(next) !== null || typedEmoji(next) !== null);
					callbacks.current.onChange(docToBody(next.doc));
				} else if (tr.selectionSet) {
					// A caret that leaves the mention or the code closes the list. The next character opens it again.
					setListOpen((was) => was && (typedMention(next) !== null || typedEmoji(next) !== null));
				}
			},
		});
		viewRef.current = view;
		if (config.autofocus) view.focus();
		return () => {
			view.destroy();
			viewRef.current = null;
		};
	}, [config]);

	// A mention that the person typed, and did not take from the list, shows as a mention too: the room
	// makes a mention of it (`textMentions`). The box asks for the principals of the handles in its text,
	// a moment after the last change, so it does not ask at each key for a handle that the person still types.
	const doc = editorState.doc;
	const wantPeople = useWantPeople();
	useEffect(() => {
		const timer = setTimeout(() => wantPeople({ handles: typedHandles(doc) }), TYPED_HANDLES_MS);
		return () => clearTimeout(timer);
	}, [wantPeople, doc]);
	// Each answer gives a new directory, and the view its decorations again.
	useEffect(() => {
		viewRef.current?.setProps({
			decorations(state) {
				const typedMentions = textMentions(state.doc, directory);
				if (typedMentions.length === 0) return null;
				return DecorationSet.create(
					state.doc,
					typedMentions.map(({ from, to }) =>
						Decoration.inline(from, to, { class: "chat-mention chat-mention-typed" }),
					),
				);
			},
		});
	}, [directory]);

	// The editable element is not a React element, so the attributes of the list go on it here.
	useEffect(() => {
		const dom = viewRef.current?.dom;
		if (!dom) return;
		if (open) {
			dom.setAttribute("aria-controls", listId);
			dom.setAttribute("aria-activedescendant", optionId(active));
			document.getElementById(optionId(active))?.scrollIntoView({ block: "nearest" });
		} else {
			dom.removeAttribute("aria-controls");
			dom.removeAttribute("aria-activedescendant");
		}
	});

	// After the link dialog closes, the editor gets the focus and its selection back.
	useEffect(() => {
		if (refocus > 0) viewRef.current?.focus();
	}, [refocus]);

	useImperativeHandle(ref, () => ({
		clear() {
			const view = viewRef.current;
			if (!view) return;
			const empty = EditorState.create({ doc: bodyToDoc(null), plugins: view.state.plugins });
			view.updateState(empty);
			stateRef.current = empty;
			setEditorState(empty);
			setListOpen(false);
		},
		focus() {
			viewRef.current?.focus();
		},
	}));

	function run(tool: Tool) {
		const view = viewRef.current;
		if (!view) return;
		if (tool.run === "link") {
			setLinkTarget(rich.linkTargetAt(view.state));
			return;
		}
		tool.run(view.state, view.dispatch, view);
		view.focus();
	}

	function closeLink() {
		setLinkTarget(null);
		setRefocus((count) => count + 1);
	}

	function editLink(command: Command) {
		const view = viewRef.current;
		if (view) command(view.state, view.dispatch, view);
		closeLink();
	}

	return (
		<div className={className ? `chat-composer-editor ${className}` : "chat-composer-editor"}>
			<div ref={mountRef} className="chat-composer-mount" />
			{files}
			<div className="chat-composer-bar">
				<FormatToolbar
					tools={TOOLS}
					state={editorState}
					editorId={id}
					disabled={false}
					onRun={run}
					className="chat-format-toolbar"
				/>
				{children}
			</div>
			<span className="visually-hidden" role="status">
				{open
					? `${typedCode ? plural(count, "emoji", "emoji") : plural(count, "suggestion")}. Use the arrow keys, Enter to take one, and Escape to close the list.`
					: ""}
			</span>
			{waiting && !open && (
				<div className={`mention-list mention-list-${placement}`} role="status">
					<div className="mention-option mention-wait">Looking for people…</div>
				</div>
			)}
			{open && (
				<div
					id={listId}
					role="listbox"
					className={`mention-list mention-list-${placement}`}
					aria-label={typed ? "People and agents to mention" : "Emoji"}
				>
					{suggestions.map((suggestion, index) => (
						// The box has the focus and the keys. A pointer selects and takes a suggestion.
						// biome-ignore lint/a11y/useKeyWithClickEvents: the keys go to the box, as the ARIA combobox pattern asks.
						<div
							key={suggestion.person.id}
							id={optionId(index)}
							role="option"
							tabIndex={-1}
							aria-selected={index === active}
							className="mention-option"
							onMouseDown={(event) => event.preventDefault()}
							onMouseMove={() => {
								if (index !== active) setSelected({ query, index });
							}}
							onClick={() => choose(index)}
						>
							<span
								className={
									isAutomated(suggestion.person.kind) ? "mention-avatar mention-avatar-agent" : "mention-avatar"
								}
								aria-hidden="true"
							>
								{initials(suggestion.person.display_name)}
							</span>
							<span className="mention-name">{suggestion.person.display_name}</span>
							{isAutomated(suggestion.person.kind) && (
								<span className="kind kind-agent">{kindTag(suggestion.person.kind)}</span>
							)}
							<span className="mention-handle">@{suggestion.handle}</span>
							{!suggestion.member && <span className="mention-note">Not in this room</span>}
						</div>
					))}
					{groups.map((group, offset) => {
						const index = suggestions.length + offset;
						return (
							// biome-ignore lint/a11y/useKeyWithClickEvents: the keys go to the box, as the ARIA combobox pattern asks.
							<div
								key={group}
								id={optionId(index)}
								role="option"
								tabIndex={-1}
								aria-selected={index === active}
								className="mention-option"
								onMouseDown={(event) => event.preventDefault()}
								onMouseMove={() => {
									if (index !== active) setSelected({ query, index });
								}}
								onClick={() => choose(index)}
							>
								<span className="mention-avatar" aria-hidden="true">
									@
								</span>
								<span className="mention-name">@{group}</span>
								<span className="mention-note">Mention each member of this room</span>
							</div>
						);
					})}
					{emojiChoices.map((choice, index) => (
						// biome-ignore lint/a11y/useKeyWithClickEvents: the keys go to the box, as the ARIA combobox pattern asks.
						<div
							key={choice.emoji}
							id={optionId(index)}
							role="option"
							tabIndex={-1}
							aria-selected={index === active}
							aria-label={choice.name}
							className="mention-option"
							onMouseDown={(event) => event.preventDefault()}
							onMouseMove={() => {
								if (index !== active) setSelected({ query, index });
							}}
							onClick={() => choose(index)}
						>
							<span className="emoji-option-glyph" aria-hidden="true">
								{choice.emoji}
							</span>
							<span className="mention-name">{choice.name}</span>
							<span className="mention-handle">:{emojiCode(choice)}:</span>
						</div>
					))}
				</div>
			)}
			{linkTarget &&
				createPortal(
					<LinkDialog
						target={linkTarget}
						onApply={(href, text) => editLink(rich.setLink(href, text))}
						onRemove={() => editLink(rich.removeLink)}
						onClose={closeLink}
					/>,
					document.body,
				)}
		</div>
	);
}

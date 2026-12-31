import "./drive.css";
import { DRIVE_LIMITS, type DriveItem } from "@asterra/contracts";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { Icon } from "../../lib/icons.tsx";
import { Link } from "../../lib/router.tsx";
import { useToast } from "../../lib/toast.tsx";
import { drivePath, isSharedDriveId } from "../../routes.ts";
import { useSession } from "../auth/session.tsx";
import { useSharedDriveAbout } from "./data.ts";
import { backPath, canShare, itemIcon, memberRole, memberRoles, canEdit as roleCanEdit, spaceInput } from "./model.ts";
import { ShareDialog } from "./ShareDialog.tsx";

/** The state of the last save of an editor. */
export type SaveState = "saved" | "saving" | "unsaved" | "error" | "conflict";

export interface DocumentHeaderProps {
	/** The doc or the sheet, as `docs.get` or `sheets.get` returned it. */
	item: DriveItem;
	/** The state of the last save. Null for a viewer, who cannot change the content. */
	saveState: SaveState | null;
	/** After a rename or a star change. The editor keeps the new item. */
	onItemChange: (item: DriveItem) => void;
	/** More controls of the editor, before the Share button. */
	actions?: ReactNode;
}

const SAVE_TEXT: Record<SaveState, string> = {
	saved: "Saved",
	saving: "Saving…",
	unsaved: "Not saved yet",
	error: "Not saved: the server did not accept the change",
	conflict: "Not saved: somebody else changed this document",
};

/**
 * The header of the Docs and the Sheets editor: the link back to Drive, the name (an editor can
 * change it), the star, the save state and the Share button.
 */
export function DocumentHeader({ item, saveState, onItemChange, actions }: DocumentHeaderProps) {
	const ownId = useSession().whoami.principal.id;
	const toast = useToast();
	const [editing, setEditing] = useState(false);
	const [name, setName] = useState(item.name);
	const [renaming, setRenaming] = useState(false);
	const [sharing, setSharing] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);
	const nameButtonRef = useRef<HTMLButtonElement>(null);
	// A disabled input loses the focus, and the blur must not send the rename a second time.
	const renamingRef = useRef(false);
	// True after a rename ends from the keyboard: the focus then goes back to the name.
	const refocusRef = useRef(false);
	const canEdit = roleCanEdit(item.role) && !item.trashed;
	const space = spaceInput(item.space_id, ownId);
	// The server gives the role in a shared drive only to a member. A person with only a grant on
	// the item gets no answer, and goes back to the shared list.
	const { about } = useSharedDriveAbout(isSharedDriveId(item.space_id) ? item.space_id : null);
	const member = memberRole(
		item,
		memberRoles(about && about.role !== "owner" ? [{ id: item.space_id, role: about.role }] : []),
	);
	const back = backPath(item, member);
	const failed = saveState === "error" || saveState === "conflict";
	const stateText = saveState === null ? (item.trashed ? "In the trash" : "View only") : SAVE_TEXT[saveState];

	useEffect(() => {
		if (editing) {
			inputRef.current?.focus();
			inputRef.current?.select();
		} else if (refocusRef.current) {
			refocusRef.current = false;
			nameButtonRef.current?.focus();
		}
	}, [editing]);

	function startRename() {
		setName(item.name);
		setEditing(true);
	}

	async function rename() {
		const trimmed = name.trim();
		if (renamingRef.current) return;
		if (!trimmed || trimmed === item.name) {
			setEditing(false);
			return;
		}
		renamingRef.current = true;
		setRenaming(true);
		try {
			const result = await api.call("drive.rename_item", { ...space, item_id: item.id, name: trimmed });
			onItemChange(result.item);
			setEditing(false);
		} catch (caught) {
			toast({ message: `The name did not change. ${errorMessage(caught)}`, tone: "error" });
			inputRef.current?.focus();
		} finally {
			renamingRef.current = false;
			setRenaming(false);
		}
	}

	async function toggleStar() {
		const starred = !item.starred;
		onItemChange({ ...item, starred });
		try {
			await api.call("drive.star_items", { ...space, item_ids: [item.id], starred });
		} catch (caught) {
			onItemChange({ ...item, starred: !starred });
			toast({ message: errorMessage(caught), tone: "error" });
		}
	}

	return (
		<header className="document-header">
			<Link
				to={back}
				className="icon-button"
				aria-label={
					back === drivePath({ kind: "shared" })
						? "Back to the items that are shared with you"
						: "Back to the folder in Drive"
				}
				title="Back to Drive"
			>
				<Icon name="back" />
			</Link>
			<Icon name={itemIcon(item)} size={22} className="document-header-icon" />
			{editing ? (
				<form
					className="document-header-form"
					onSubmit={(event: FormEvent<HTMLFormElement>) => {
						event.preventDefault();
						refocusRef.current = true;
						void rename();
					}}
				>
					<label className="visually-hidden" htmlFor="document-name">
						Name
					</label>
					<input
						id="document-name"
						ref={inputRef}
						className="input document-header-input"
						value={name}
						maxLength={DRIVE_LIMITS.nameChars}
						autoComplete="off"
						disabled={renaming}
						onChange={(event) => setName(event.target.value)}
						onBlur={() => void rename()}
						onKeyDown={(event) => {
							if (event.key !== "Escape") return;
							event.preventDefault();
							refocusRef.current = true;
							setEditing(false);
						}}
					/>
				</form>
			) : (
				<h1 className="document-header-name">
					{canEdit ? (
						<button
							ref={nameButtonRef}
							type="button"
							className="document-header-rename"
							title="Rename"
							onClick={startRename}
						>
							{item.name}
							<span className="visually-hidden">, rename</span>
						</button>
					) : (
						item.name
					)}
				</h1>
			)}
			<button
				type="button"
				className={`icon-button document-header-star${item.starred ? " icon-button-star" : ""}`}
				aria-label={item.starred ? "Remove star" : "Star"}
				aria-pressed={item.starred}
				title={item.starred ? "Remove star" : "Star"}
				onClick={() => void toggleStar()}
			>
				<Icon name="star" filled={item.starred} />
			</button>
			<p
				className={failed ? "document-header-state document-header-state-error" : "document-header-state"}
				role="status"
				title={stateText}
			>
				{stateText}
			</p>
			<span className="document-header-spacer" />
			{actions}
			{canShare(item) && (
				<button type="button" className="button button-primary" aria-label="Share" onClick={() => setSharing(true)}>
					<Icon name="share" size={18} />
					<span className="document-header-share">Share</span>
				</button>
			)}
			{sharing && <ShareDialog item={item} onClose={() => setSharing(false)} />}
		</header>
	);
}

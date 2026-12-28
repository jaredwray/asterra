import "./versions.css";
import type { DocumentVersion, DriveItem, OutputOf } from "@asterra/contracts";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { ConfirmDialog } from "../../lib/ConfirmDialog.tsx";
import { Dialog } from "../../lib/Dialog.tsx";
import { fullDate } from "../../lib/format.ts";
import { Icon } from "../../lib/icons.tsx";
import { useToast } from "../../lib/toast.tsx";
import { useSession } from "../auth/session.tsx";
import { spaceInput } from "../drive/model.ts";
import { afterDelete, authorsText, canDeleteVersions, keepText, versionDays, versionTime } from "./versionsModel.ts";

export interface VersionHistoryProps {
	item: DriveItem;
	/** The read-only view of one version. The page of the doc or of the sheet gives its own view. */
	view: (version: DocumentVersion) => ReactNode;
	/** Saves the changes of the page. Returns false when the server does not have all of them. */
	saveChanges: () => Promise<boolean>;
	/** Shows the restored content in the page. */
	onRestored: (restored: OutputOf<"versions.restore">) => void;
}

/** The button in the header of a doc or a sheet that opens the version history. Only an editor gets it. */
export function VersionHistory(props: VersionHistoryProps) {
	const [open, setOpen] = useState(false);
	return (
		<>
			<button
				type="button"
				className="icon-button"
				aria-label="Version history"
				title="Version history"
				onClick={() => setOpen(true)}
			>
				<Icon name="history" />
			</button>
			{open && <VersionHistoryDialog {...props} onClose={() => setOpen(false)} />}
		</>
	);
}

function VersionHistoryDialog({
	item,
	view,
	saveChanges,
	onRestored,
	onClose,
}: VersionHistoryProps & { onClose: () => void }) {
	const ownId = useSession().whoami.principal.id;
	const toast = useToast();
	const [history, setHistory] = useState<{ versions: DocumentVersion[]; max_days: number | null } | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [deleting, setDeleting] = useState<DocumentVersion | null>(null);
	/** The version to restore, with the key of the call: a new try after a lost answer restores nothing two times. */
	const [restoring, setRestoring] = useState<{ version: DocumentVersion; key: string } | null>(null);
	const listRef = useRef<HTMLElement>(null);
	const baseId = useId();
	const { id: itemId, space_id: spaceId } = item;

	const load = useCallback(async () => {
		setLoadError(null);
		try {
			const result = await api.call("versions.list", { ...spaceInput(spaceId, ownId), item_id: itemId });
			setHistory(result);
			setSelectedId((current) => current ?? result.versions[0]?.id ?? null);
		} catch (caught) {
			setLoadError(errorMessage(caught));
		}
	}, [itemId, spaceId, ownId]);

	useEffect(() => {
		void load();
	}, [load]);

	const versions = history?.versions ?? [];
	const selected = versions.find((version) => version.id === selectedId) ?? null;

	async function remove(version: DocumentVersion) {
		await api.call("versions.delete", {
			...spaceInput(spaceId, ownId),
			item_id: itemId,
			version_ids: [version.id],
		});
		setSelectedId(afterDelete(versions, version.id));
		setHistory((current) =>
			current ? { ...current, versions: current.versions.filter((entry) => entry.id !== version.id) } : current,
		);
		toast({ message: "The version is deleted." });
		// The Delete button can go away with the last version. The focus must stay in the dialog.
		listRef.current?.focus();
	}

	async function restore({ version, key }: { version: DocumentVersion; key: string }) {
		// The version from just before the restore must have the last changes of this page.
		if (!(await saveChanges())) {
			throw new Error(
				"Your last changes are not saved, so nothing is restored. Try again, or close the version history to see the reason.",
			);
		}
		const restored = await api.call("versions.restore", {
			...spaceInput(spaceId, ownId),
			item_id: itemId,
			version_id: version.id,
			idempotency_key: key,
		});
		onRestored(restored);
		toast({ message: `The version of ${fullDate(version.modified_at)} is restored.` });
		onClose();
	}

	return (
		<>
			<Dialog title={`Version history of “${item.name}”`} onClose={onClose} className="versions-dialog">
				<div className="versions-body">
					<nav ref={listRef} className="versions-list" aria-label="Versions" tabIndex={-1}>
						{history === null && loadError === null && (
							<p className="versions-note" role="status">
								<span className="spinner spinner-small" aria-hidden="true" /> Loading versions…
							</p>
						)}
						{loadError !== null && (
							<p className="form-error versions-note" role="alert">
								The versions did not load. {loadError}{" "}
								<button type="button" className="link-button" onClick={() => void load()}>
									Try again
								</button>
							</p>
						)}
						{history !== null && versions.length === 0 && (
							<p className="versions-note">
								There are no older versions. Asterra keeps one when a change comes after a break of 15 minutes, and one
								each hour while people work.
							</p>
						)}
						{versionDays(versions).map((day, index) => (
							<section key={day.versions[0]?.id} aria-labelledby={`${baseId}-${index}`}>
								<h3 id={`${baseId}-${index}`} className="versions-day">
									{day.label}
								</h3>
								<ul>
									{day.versions.map((version) => (
										<li key={version.id}>
											<button
												type="button"
												className="versions-row"
												aria-current={version.id === selectedId}
												onClick={() => setSelectedId(version.id)}
											>
												<span className="versions-time">{versionTime(version)}</span>
												<span className="versions-authors">{authorsText(version)}</span>
												{version.reason === "restore" && <span className="versions-authors">Before a restore</span>}
											</button>
										</li>
									))}
								</ul>
							</section>
						))}
						{history !== null && <p className="versions-note">{keepText(history.max_days)}</p>}
					</nav>
					{selected && (
						<section className="versions-view" aria-label={`The version of ${fullDate(selected.modified_at)}`}>
							<header className="versions-view-header">
								<p>
									<strong>{fullDate(selected.modified_at)}</strong> <span>Read only</span>
								</p>
								<div className="versions-actions">
									<button
										type="button"
										className="button button-small button-primary"
										onClick={() => setRestoring({ version: selected, key: crypto.randomUUID() })}
									>
										<Icon name="restore" size={16} />
										Restore version
									</button>
									{canDeleteVersions(item) && (
										<button type="button" className="button button-small" onClick={() => setDeleting(selected)}>
											<Icon name="trash" size={16} />
											Delete version
										</button>
									)}
								</div>
							</header>
							{view(selected)}
						</section>
					)}
				</div>
			</Dialog>
			{restoring && (
				<ConfirmDialog
					title="Restore this version?"
					confirmLabel="Restore version"
					onConfirm={() => restore(restoring)}
					onClose={() => setRestoring(null)}
				>
					<p>
						The {item.kind === "sheet" ? "sheet" : "doc"} gets the content of {fullDate(restoring.version.modified_at)}.
						Each person who has it open sees the change at once. The content from now stays in the version history, so
						you can go back.
					</p>
				</ConfirmDialog>
			)}
			{deleting && (
				<ConfirmDialog
					title="Delete this version?"
					confirmLabel="Delete version"
					danger
					onConfirm={() => remove(deleting)}
					onClose={() => setDeleting(null)}
				>
					<p>
						Nobody can read or get back the version of {fullDate(deleting.modified_at)} after this. The current content
						does not change.
					</p>
				</ConfirmDialog>
			)}
		</>
	);
}

/** The data of one version for its view: the state of the load, and a new try after a failure. */
export function VersionContent<T>({
	load,
	children,
}: {
	/** Reads the version. The caller gives a new `key` for a different version. */
	load: () => Promise<T>;
	children: (data: T) => ReactNode;
}) {
	const loadRef = useRef(load);
	const [state, setState] = useState<{ data: T } | { error: string } | null>(null);

	const read = useCallback(() => {
		let current = true;
		setState(null);
		loadRef.current().then(
			(data) => current && setState({ data }),
			(caught: unknown) => current && setState({ error: errorMessage(caught) }),
		);
		return () => {
			current = false;
		};
	}, []);

	useEffect(() => read(), [read]);

	if (state === null) {
		return (
			<p className="list-state" role="status">
				<span className="spinner" aria-hidden="true" />
				Loading the version…
			</p>
		);
	}
	if ("error" in state) {
		return (
			<div className="list-state" role="alert">
				<p>The version did not load. {state.error}</p>
				<button type="button" className="button" onClick={read}>
					Try again
				</button>
			</div>
		);
	}
	return children(state.data);
}

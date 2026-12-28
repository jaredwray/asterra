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
import { VersionNameDialog } from "./VersionNameDialog.tsx";
import {
	afterDelete,
	authorsText,
	canDeleteVersions,
	keepText,
	reasonText,
	shownVersions,
	unnameText,
	versionDays,
	versionTime,
} from "./versionsModel.ts";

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
	/** The version that gets a name. `current` is the content of now, with the key of the call. */
	const [naming, setNaming] = useState<{ version: DocumentVersion } | { current: string } | null>(null);
	/** The version that loses its name. `deleted` has the versions that then go away at once. */
	const [unnaming, setUnnaming] = useState<{ version: DocumentVersion; deleted: string[] } | null>(null);
	const [onlyNamed, setOnlyNamed] = useState(false);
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
	const shown = shownVersions(versions, onlyNamed);
	const selected = shown.find((version) => version.id === selectedId) ?? null;

	function filter(on: boolean) {
		setOnlyNamed(on);
		const next = shownVersions(versions, on);
		if (!next.some((version) => version.id === selectedId)) setSelectedId(next[0]?.id ?? null);
	}

	/** Shows the list after a version lost its name or went away. The filter ends with the last name. */
	function settle(id: string, next: DocumentVersion[]) {
		const filtered = onlyNamed && next.some((version) => version.name !== null);
		const visible = shownVersions(next, filtered);
		if (!visible.some((version) => version.id === id)) {
			const near = shown.filter((version) => version.id === id || visible.some((entry) => entry.id === version.id));
			setSelectedId(afterDelete(near, id) ?? visible[0]?.id ?? null);
		}
		setOnlyNamed(filtered);
		setHistory((current) => (current ? { ...current, versions: next } : current));
	}

	const dialogOpen = naming !== null || unnaming !== null || deleting !== null || restoring !== null;
	// The button that opened a dialog can go away with the name or the version. The focus must stay in the history.
	useEffect(() => {
		if (!dialogOpen && document.activeElement === document.body) listRef.current?.focus();
	}, [dialogOpen]);

	async function giveName(target: { version: DocumentVersion } | { current: string }, name: string) {
		const input = { ...spaceInput(spaceId, ownId), item_id: itemId, name };
		if ("version" in target) {
			const { version } = await api.call("versions.update", { ...input, version_id: target.version.id });
			replace(version);
		} else {
			if (!(await saveChanges())) {
				throw new Error(
					"Your last changes are not saved, so no version is made. Try again, or close the version history to see the reason.",
				);
			}
			const { version } = await api.call("versions.create", { ...input, idempotency_key: `${target.current} ${name}` });
			setHistory((current) =>
				current
					? { ...current, versions: [version, ...current.versions.filter((entry) => entry.id !== version.id)] }
					: current,
			);
			setSelectedId(version.id);
		}
		toast({ message: `The version has the name “${name}”.` });
	}

	function replace(version: DocumentVersion) {
		setHistory((current) =>
			current
				? { ...current, versions: current.versions.map((entry) => (entry.id === version.id ? version : entry)) }
				: current,
		);
	}

	const withoutName = (version: DocumentVersion, dry_run: boolean) =>
		api.call("versions.update", {
			...spaceInput(spaceId, ownId),
			item_id: itemId,
			version_id: version.id,
			name: null,
			dry_run,
		});

	/** Asks the server what the version does without its name, so the confirmation can tell it. */
	async function askUnname(version: DocumentVersion) {
		try {
			const { deleted_ids: deleted } = await withoutName(version, true);
			setUnnaming({ version, deleted });
		} catch (caught) {
			toast({ message: errorMessage(caught), tone: "error" });
		}
	}

	async function unname(version: DocumentVersion) {
		const { version: changed, deleted_ids: deleted } = await withoutName(version, false);
		const next = versions
			.filter((entry) => !deleted.includes(entry.id))
			.map((entry) => (entry.id === version.id ? changed : entry));
		settle(version.id, next);
		toast({ message: deleted.includes(version.id) ? "The version is deleted." : "The name is removed." });
	}

	async function remove(version: DocumentVersion) {
		await api.call("versions.delete", {
			...spaceInput(spaceId, ownId),
			item_id: itemId,
			version_ids: [version.id],
		});
		settle(
			version.id,
			versions.filter((entry) => entry.id !== version.id),
		);
		toast({ message: "The version is deleted." });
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
						{history !== null && (
							<div className="versions-tools">
								<button
									type="button"
									className="button button-small"
									onClick={() => setNaming({ current: crypto.randomUUID() })}
								>
									<Icon name="tag" size={16} />
									Name current version
								</button>
								{versions.some((version) => version.name !== null) && (
									<label className="versions-filter">
										<input
											type="checkbox"
											className="checkbox"
											checked={onlyNamed}
											onChange={(event) => filter(event.target.checked)}
										/>
										Only versions with a name
									</label>
								)}
							</div>
						)}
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
								There are no older versions. Give the current version a name to keep it. Asterra also keeps a version
								when a change comes after a break of 15 minutes, and one each hour while people work.
							</p>
						)}
						{versionDays(shown).map((day, index) => (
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
												{version.name !== null && <span className="versions-name">{version.name}</span>}
												<span className="versions-time">{versionTime(version)}</span>
												<span className="versions-authors">{authorsText(version)}</span>
												{version.reason !== null && <span className="versions-authors">{reasonText(version)}</span>}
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
									{selected.name !== null && <strong className="versions-name">{selected.name}</strong>}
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
									<button
										type="button"
										className="button button-small"
										onClick={() => setNaming({ version: selected })}
									>
										<Icon name="tag" size={16} />
										{selected.name === null ? "Name version" : "Rename version"}
									</button>
									{selected.name !== null && (
										<button type="button" className="button button-small" onClick={() => void askUnname(selected)}>
											Remove name
										</button>
									)}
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
			{naming && (
				<VersionNameDialog
					title={
						"current" in naming
							? "Name the current version"
							: naming.version.name === null
								? "Name this version"
								: "Rename this version"
					}
					initial={"version" in naming ? (naming.version.name ?? "") : ""}
					onSubmit={(name) => giveName(naming, name)}
					onClose={() => setNaming(null)}
				>
					A version with a name stays until somebody deletes it or removes its name.
				</VersionNameDialog>
			)}
			{unnaming && (
				<ConfirmDialog
					title="Remove the name of this version?"
					confirmLabel={unnaming.deleted.includes(unnaming.version.id) ? "Remove name and version" : "Remove name"}
					danger={unnaming.deleted.length > 0}
					onConfirm={() => unname(unnaming.version)}
					onClose={() => setUnnaming(null)}
				>
					<p>{unnameText(unnaming.version, unnaming.deleted)}</p>
				</ConfirmDialog>
			)}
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

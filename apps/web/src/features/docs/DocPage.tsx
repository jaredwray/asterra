import { setPageTitle } from "../../lib/pageTitle.ts";
import "./docs.css";
import { ApiError, type DriveItem } from "@asterra/contracts";
import type { Node } from "prosemirror-model";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { saveBytes } from "../../lib/base64.ts";
import { openSocket } from "../../lib/browserSocket.ts";
import { Icon } from "../../lib/icons.tsx";
import { useOpenWork } from "../../lib/openWork.ts";
import { Link, navigate } from "../../lib/router.tsx";
import { useToast } from "../../lib/toast.tsx";
import { SavedMark } from "../../offline/SavedMark.tsx";
import { useReloadWhenBack } from "../../offline/useReloadWhenBack.ts";
import { DRIVE_PATH, itemPath } from "../../routes.ts";
import { useSession } from "../auth/session.tsx";
import { DocumentHeader } from "../drive/DocumentHeader.tsx";
import { LiveEditors } from "../drive/LiveEditors.tsx";
import { Menu } from "../drive/Menu.tsx";
import { canEdit } from "../drive/model.ts";
import { createCopyGate } from "../drive/savedCopy.ts";
import { VersionHistory } from "../versions/VersionHistory.tsx";
import { DocEditor } from "./DocEditor.tsx";
import { DocVersionView } from "./DocVersionView.tsx";
import { DocImages } from "./images.ts";
import { LIVE_START, LiveDoc, type LiveState } from "./live.ts";
import { RemovedText } from "./RemovedText.tsx";
import { contentToDoc } from "./schema.ts";

export interface DocPageProps {
	/** The drive that holds the doc. */
	spaceId: string;
	itemId: string;
}

type LoadState =
	| { status: "loading" }
	/** `missing` is true when the doc does not exist, or the person has no access to it. */
	| { status: "error"; message: string; missing: boolean }
	| { status: "ready" };

interface Loaded {
	item: DriveItem;
	/** The document that the editor shows first, and again after each change of `version`. */
	doc: Node;
	version: number;
	/** The time that offline mode saved the doc, or null for a doc from the server. A saved doc is read-only. */
	savedAt: number | null;
}

/** What the error of a save means for the change. */
function kindOf(error: unknown): "conflict" | "refused" | "unknown" {
	if (!(error instanceof ApiError) || error.status >= 500) return "unknown";
	return error.code === "conflict" ? "conflict" : "refused";
}

/** The file name of the Markdown download. A name that ends with .md keeps it. */
function markdownName(name: string): string {
	return /\.md$/i.test(name) ? name : `${name}.md`;
}

/**
 * The Docs editor for one doc: the header, the formatting toolbar and the text. Each change goes to the server a
 * moment after it, and the changes of other people and agents show at once. A viewer can read the doc only.
 */
export function DocPage({ spaceId, itemId }: DocPageProps) {
	const toast = useToast();
	const ownId = useSession().whoami.principal.id;
	const [load, setLoad] = useState<LoadState>({ status: "loading" });
	const [loaded, setLoaded] = useState<Loaded | null>(null);
	const [liveState, setLiveState] = useState<LiveState>(LIVE_START);
	const [reloading, setReloading] = useState(false);
	const [downloading, setDownloading] = useState(false);
	/** The connection and the images of the doc that is open. The page makes one of each for each doc. */
	const [parts, setParts] = useState<{ live: LiveDoc; images: DocImages } | null>(null);
	const partsRef = useRef<typeof parts>(null);
	/** True while an image uploads. The doc on the server does not have that image yet. */
	const [uploading, setUploading] = useState(false);
	/** The drive that holds the doc now, when the doc moved while the page was open. */
	const [movedTo, setMovedTo] = useState<string | null>(null);
	const spaceRef = useRef(spaceId);
	/** Grows with each request for the doc. Only the answer of the newest request is used. */
	const requestRef = useRef(0);
	/** The saved copy of offline mode (`savedCopy.ts`): after an answer of the server, a saved answer is a failure. */
	const savedAtRef = useRef<number | null>(null);
	const gate = useMemo(() => {
		void spaceId;
		void itemId;
		return createCopyGate((at) => {
			savedAtRef.current = at;
		});
	}, [spaceId, itemId]);

	/** Reads the doc. The page takes the item and the images, and the caller decides about the text. */
	const read = useCallback(async () => {
		const result = gate.take(await api.call("docs.get", { space_id: spaceRef.current, item_id: itemId }));
		partsRef.current?.images.setAll(result.images);
		setLoaded((current) => (current ? { ...current, item: result.item } : current));
		return result;
	}, [itemId, gate]);

	/** Gets the doc and shows it. The changes of the editor that are not saved are lost. */
	const open = useCallback(
		async (quiet: boolean) => {
			const request = ++requestRef.current;
			if (!quiet) setLoad({ status: "loading" });
			try {
				const result = await read();
				if (request !== requestRef.current) return;
				const at = savedAtRef.current;
				partsRef.current?.live.reset(result.revision);
				const doc = contentToDoc(result.content);
				setLoaded((current) => ({ item: result.item, doc, version: (current?.version ?? 0) + 1, savedAt: at }));
				setLoad({ status: "ready" });
			} catch (caught) {
				if (request !== requestRef.current) return;
				if (quiet) throw caught;
				const missing = caught instanceof ApiError && (caught.code === "not_found" || caught.code === "forbidden");
				setLoad({ status: "error", message: errorMessage(caught), missing });
			}
		},
		[read],
	);

	// One connection and one image store for each doc. When the page closes, the last changes still go out.
	useEffect(() => {
		spaceRef.current = spaceId;
		const images = new DocImages({ spaceId, itemId });
		/** Reads the item and the images again. The next read tries again after a failure. */
		const refresh = () => void read().catch(() => {});
		/** False after the page opened a different doc. This one can still send its last changes then. */
		const isOpen = () => partsRef.current?.images === images;
		const live = new LiveDoc({
			spaceId,
			itemId,
			connect: openSocket,
			save: async ({ spaceId: space, content, baseRevision, clientId }) => {
				const result = await api.call("docs.update", {
					space_id: space,
					item_id: itemId,
					content,
					base_revision: baseRevision,
					on_conflict: "merge",
					...(clientId === null ? {} : { client_id: clientId }),
				});
				if (isOpen()) setLoaded((current) => (current ? { ...current, item: result.item } : current));
				return { revision: result.revision, content: result.content ?? null };
			},
			read,
			expectImages: (ids) => {
				if (images.expect(ids) && isOpen()) refresh();
			},
			kindOf,
			describe: errorMessage,
			onState: setLiveState,
			onMoved: (space) => {
				if (!isOpen()) return;
				spaceRef.current = space;
				setMovedTo(space);
			},
			onRole: () => {
				if (isOpen()) refresh();
			},
			onEnd: () => {
				if (isOpen()) void open(false);
			},
			onRestored: () => {
				if (isOpen()) void open(false);
			},
		});
		const next = { live, images };
		partsRef.current = next;
		setParts(next);
		setUploading(false);
		setMovedTo(null);
		setLiveState(LIVE_START);
		const stopListening = images.subscribe(() => setUploading(images.busy));
		void open(false);
		return () => {
			requestRef.current += 1;
			stopListening();
			images.dispose();
			void live.close();
			partsRef.current = null;
		};
	}, [spaceId, itemId, open, read]);

	const name = loaded?.item.name ?? null;
	useEffect(() => {
		setPageTitle(`${name ?? "Doc"} – Asterra Docs`);
	}, [name]);

	useEffect(() => {
		if (load.status !== "ready" || !parts) return;
		const wake = () => {
			parts.live.wake();
			// A new name or a new star of the item does not come through the socket.
			void read().catch(() => {});
		};
		// A hidden tab can close without notice, so it sends its changes at once.
		const onVisibility = () => {
			if (document.visibilityState === "hidden") void parts.live.flush();
			else wake();
		};
		const onOnline = () => parts.live.wake();
		window.addEventListener("online", onOnline);
		window.addEventListener("focus", wake);
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			window.removeEventListener("online", onOnline);
			window.removeEventListener("focus", wake);
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}, [load.status, parts, read]);

	// A saved copy loads the doc of the server when the server answers again. The copy has no changes to lose. A full
	// load shows the error of the server: a doc that the person can no longer read does not stay on the screen.
	useReloadWhenBack(loaded?.savedAt != null, () => void open(false));

	// The browser asks before it closes a tab with changes that the server does not have.
	// An image that still uploads is not in a save. The save can end before the upload, so the state
	// of the save alone would let the tab close without a warning, and the image would be lost.
	const unsaved = liveState.save !== "saved" || uploading;
	useOpenWork("save", unsaved);
	useEffect(() => {
		if (!unsaved) return;
		const warn = (event: BeforeUnloadEvent) => {
			event.preventDefault();
			event.returnValue = "";
		};
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [unsaved]);

	// The address has the drive of the doc. After a move, the page of the new address opens when all changes are saved.
	useEffect(() => {
		if (movedTo === null || movedTo === spaceId || unsaved) return;
		toast({ message: "This doc moved to a different drive." });
		const path = itemPath({ kind: "doc", space_id: movedTo, id: itemId });
		if (path) navigate(path, { replace: true });
	}, [movedTo, spaceId, itemId, unsaved, toast]);

	const onItemChange = useCallback((item: DriveItem) => {
		setLoaded((current) => (current ? { ...current, item } : current));
	}, []);

	async function loadNewVersion() {
		setReloading(true);
		try {
			await open(true);
		} catch (caught) {
			toast({ message: `The new version did not load. ${errorMessage(caught)}`, tone: "error" });
		} finally {
			setReloading(false);
		}
	}

	/** Saves the Markdown of the doc as a file, from the server, after the save of the last changes. */
	async function download() {
		setDownloading(true);
		try {
			await partsRef.current?.live.flush();
			const result = await read();
			saveBytes(
				new TextEncoder().encode(result.markdown),
				markdownName(result.item.name),
				"text/markdown;charset=utf-8",
			);
			if (partsRef.current?.live.dirty) {
				toast({ message: "The download does not have your last changes, because they are not saved." });
			}
		} catch (caught) {
			toast({ message: `The download failed. ${errorMessage(caught)}`, tone: "error" });
		} finally {
			setDownloading(false);
		}
	}

	if (load.status === "loading" || (load.status === "ready" && (loaded === null || parts === null))) {
		return (
			<main id="main" className="doc-page" tabIndex={-1}>
				<p className="list-state" role="status">
					<span className="spinner" aria-hidden="true" />
					Loading the doc…
				</p>
			</main>
		);
	}

	if (load.status === "error" || loaded === null || parts === null) {
		const missing = load.status === "error" && load.missing;
		const message = load.status === "error" ? load.message : "";
		return (
			<main id="main" className="doc-page" tabIndex={-1}>
				<div className="list-state" role="alert">
					<h1 className="doc-state-title">{missing ? "The doc is not available" : "The doc did not load"}</h1>
					<p>{missing ? "This doc does not exist, or you have no access to it." : message}</p>
					<p className="doc-state-actions">
						{!missing && (
							<button type="button" className="button button-primary" onClick={() => void open(false)}>
								Try again
							</button>
						)}
						<Link to={DRIVE_PATH} className="button">
							Go to Drive
						</Link>
					</p>
				</div>
			</main>
		);
	}

	const { item } = loaded;
	const { live, images } = parts;
	// The server refuses a change to a doc in the trash, so its owner gets the text read-only too.
	const { save: saveState, ended } = liveState;
	const editable =
		canEdit(item.role) && !item.trashed && (liveState.role === null || canEdit(liveState.role)) && !ended;
	/** The person cannot change the doc now, and the last changes are not saved. */
	const lost = ended || (!editable && saveState === "error");

	return (
		<main id="main" className="doc-page" tabIndex={-1}>
			<DocumentHeader
				item={item}
				saveState={editable ? (uploading && saveState === "saved" ? "unsaved" : saveState) : null}
				onItemChange={onItemChange}
				actions={
					<>
						<span className="live-connection" role="status">
							{liveState.connected ? "" : "Not connected"}
						</span>
						<LiveEditors kind="doc" editors={liveState.editors} ownId={ownId} />
						{editable && (
							<VersionHistory
								item={item}
								view={(version) => <DocVersionView key={version.id} item={item} version={version} />}
								saveChanges={async () => {
									await live.flush();
									return !live.dirty && !uploading;
								}}
								onRestored={(restored) => {
									onItemChange(restored.item);
									// With a socket, the steps arrive without a request. With no socket, this reads the doc.
									live.wake();
								}}
							/>
						)}
						{/* The button shows only an icon, and a touch screen shows no tooltip. The menu tells the
						format before the browser saves the file. */}
						<Menu
							label="Download"
							className="icon-button"
							items={[
								{
									key: "markdown",
									label: "Download as Markdown (.md)",
									icon: "download",
									onSelect: () => void download(),
								},
							]}
							disabled={downloading}
						>
							<Icon name="download" />
						</Menu>
					</>
				}
			/>
			{editable && saveState === "conflict" && (
				<div className="doc-notice doc-notice-warning" role="alert">
					<Icon name="warning" />
					<p>
						Somebody changed the same text, so your last changes cannot be saved. Copy the text that you want to keep.
						Then load the new version: the changes that are not saved are lost.
					</p>
					<button type="button" className="button" onClick={() => void loadNewVersion()} disabled={reloading}>
						{reloading ? "Loading…" : "Load the new version"}
					</button>
				</div>
			)}
			{editable && saveState === "error" && (
				<div className="doc-notice doc-notice-error" role="alert">
					<Icon name="warning" />
					<p>
						Your last changes are not saved. {liveState.error} The editor keeps them and tries again after the next
						change.
					</p>
					<button type="button" className="button" onClick={() => live.retry()}>
						Try again
					</button>
				</div>
			)}
			{liveState.removed !== "" && <RemovedText text={liveState.removed} onClose={() => live.forgetRemoved()} />}
			{lost && (
				<div className="doc-notice doc-notice-error" role="alert">
					<Icon name="warning" />
					<p>
						{ended ? "You have no access to this doc now." : "You can only read this doc now."} Your last changes are
						not saved. Copy the text that you want to keep. Then load the doc again.
					</p>
					<button type="button" className="button" onClick={() => void open(false)}>
						Load again
					</button>
				</div>
			)}
			{!editable && loaded.savedAt !== null && (
				<p className="doc-notice" role="note">
					<Icon name="eye" />
					<span>This is a saved copy. You cannot change it with no connection.</span>
					<SavedMark at={loaded.savedAt} />
				</p>
			)}
			{!editable && !lost && loaded.savedAt === null && (
				<p className="doc-notice" role="note">
					<Icon name="eye" />
					<span>You can read this doc. Only the owner and editors can change it.</span>
				</p>
			)}
			<DocEditor
				// A different doc gets a new editor, with the image store of that doc.
				// A saved copy has no connection.
				key={`${images.target.itemId}/${loaded.savedAt === null}`}
				images={images}
				live={loaded.savedAt === null ? live : undefined}
				doc={loaded.doc}
				version={loaded.version}
				editable={editable && saveState !== "conflict"}
				label={`Text of ${item.name}`}
			/>
		</main>
	);
}

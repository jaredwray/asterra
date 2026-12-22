import "./public.css";
import type { PublicDoc, PublicSheet } from "@asterra/contracts";
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { errorMessage } from "../../lib/api.ts";
import { Icon } from "../../lib/icons.tsx";
import { setPageTitle } from "../../lib/pageTitle.ts";
import { useToast } from "../../lib/toast.tsx";
import "../docs/docs.css";
import { DocEditor } from "../docs/DocEditor.tsx";
import { DocImages } from "../docs/images.ts";
import { contentToDoc } from "../docs/schema.ts";
import { toCellMap, viewCells } from "../sheets/cells.ts";
import { formatsOf } from "../sheets/formats.ts";
import "../sheets/sheets.css";
import { newTabMemory, SheetEditor, type TabMemory } from "../sheets/SheetEditor.tsx";
import { SheetTabs, tabElementId } from "../sheets/SheetTabs.tsx";
import {
	type PublicDocument,
	type PublicRef,
	readPublicDocument,
	readPublicImage,
	readPublicSheet,
} from "./publicDocuments.ts";

// The page of a doc or a sheet that is open to each person with the link, for a visitor who is not signed in. It is
// read-only. It has the address of the document in the app, so one link is good for each person.

interface PublicDocumentPageProps {
	document: PublicRef;
	/** The page to show when no public document has the link: the sign-in page. */
	fallback: ReactNode;
	/** The visitor wants to sign in, to open the document in the app. */
	onSignIn: () => void;
}

export function PublicDocumentPage({ document, fallback, onSignIn }: PublicDocumentPageProps) {
	// Undefined while the document loads, and null when it is not public.
	const [found, setFound] = useState<PublicDocument | null | undefined>(undefined);

	useEffect(() => {
		let current = true;
		readPublicDocument(document)
			// The sign-in page is also the answer to a failure: a person of the organization can still sign in.
			.catch(() => null)
			.then((next) => {
				if (current) setFound(next);
			});
		return () => {
			current = false;
		};
	}, [document]);

	const item = found?.data.item;
	useEffect(() => {
		if (item) setPageTitle(`${item.name} – Asterra`);
	}, [item]);

	if (found === undefined) {
		return (
			<div className="boot" aria-live="polite">
				<span className="spinner" aria-hidden="true" />
				<span>Loading the document…</span>
			</div>
		);
	}
	if (found === null) return fallback;
	return (
		<main id="main" className={`public-document ${found.page === "doc" ? "doc-page" : "sheet-page"}`}>
			<header className="document-header public-document-header">
				<Icon name={found.page} size={22} className="public-document-icon" />
				<h1 className="public-document-name">{found.data.item.name}</h1>
				<p className="public-document-note">Anyone with the link can read this</p>
				<button type="button" className="button" onClick={onSignIn}>
					Sign in
				</button>
			</header>
			{found.page === "doc" ? (
				<PublicDocView document={document} data={found.data} />
			) : (
				<PublicSheetView document={document} data={found.data} />
			)}
		</main>
	);
}

const NO_CHANGE = () => {};

function PublicDocView({ document, data }: { document: PublicRef; data: PublicDoc }) {
	const doc = useMemo(() => contentToDoc(data.content), [data]);
	const [images, setImages] = useState<DocImages | null>(null);
	useEffect(() => {
		const store = new DocImages(document, undefined, (id) => readPublicImage(document, id));
		store.setAll(data.images);
		setImages(store);
		return () => store.dispose();
	}, [document, data]);
	if (!images) return null;
	return (
		<DocEditor
			images={images}
			doc={doc}
			version={1}
			editable={false}
			label={`Text of ${data.item.name}`}
			onChange={NO_CHANGE}
		/>
	);
}

function PublicSheetView({ document, data }: { document: PublicRef; data: PublicSheet }) {
	const toast = useToast();
	const baseId = useId();
	const panelId = useId();
	const [shown, setShown] = useState(data);
	/** The tab that the visitor selected. Its cells can still be on their way. */
	const [active, setActive] = useState(data.tab_id);
	const activeRef = useRef(active);
	const memories = useRef(new Map<string, TabMemory>());
	const loading = shown.tab_id !== active;
	const { cells, formats } = useMemo(() => {
		const map = toCellMap(loading ? [] : shown.cells);
		return { cells: viewCells(map), formats: formatsOf(map) };
	}, [shown, loading]);
	const inputOf = useCallback((cell: string) => cells.get(cell)?.input ?? "", [cells]);

	let memory = memories.current.get(active);
	if (!memory) {
		memory = newTabMemory();
		memories.current.set(active, memory);
	}

	async function select(tabId: string) {
		const before = activeRef.current;
		if (tabId === before) return;
		activeRef.current = tabId;
		setActive(tabId);
		try {
			const next = await readPublicSheet(document, tabId);
			if (activeRef.current === tabId) setShown(next);
		} catch (error) {
			if (activeRef.current !== tabId) return;
			activeRef.current = shown.tab_id;
			setActive(shown.tab_id);
			toast({ message: `The tab did not load. ${errorMessage(error)}`, tone: "error" });
		}
	}

	const index = shown.tabs.findIndex((tab) => tab.id === active);
	return (
		<>
			<div role="tabpanel" id={panelId} aria-labelledby={tabElementId(baseId, active)} className="sheet-panel">
				<SheetEditor
					key={active}
					name={`${data.item.name}, ${shown.tabs[index]?.name ?? ""}`}
					cells={cells}
					formats={formats}
					readOnly
					loading={loading}
					memory={memory}
					onSwitchTab={(step) => {
						const next = shown.tabs[index + step];
						if (next) void select(next.id);
					}}
					inputOf={inputOf}
					onCommit={NO_CHANGE}
					onFormat={NO_CHANGE}
				/>
			</div>
			<SheetTabs
				baseId={baseId}
				panelId={panelId}
				tabs={shown.tabs}
				activeTab={active}
				readOnly
				onSelect={(tabId) => void select(tabId)}
				onChange={async () => {}}
			/>
		</>
	);
}

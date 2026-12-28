import "./public.css";
import type { PublicDoc } from "@asterra/contracts";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Icon } from "../../lib/icons.tsx";
import { setPageTitle } from "../../lib/pageTitle.ts";
import "../docs/docs.css";
import { DocEditor } from "../docs/DocEditor.tsx";
import { DocImages } from "../docs/images.ts";
import { contentToDoc } from "../docs/schema.ts";
import { ReadOnlySheet } from "../sheets/ReadOnlySheet.tsx";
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
				<ReadOnlySheet
					name={found.data.item.name}
					data={found.data}
					readTab={(tabId) => readPublicSheet(document, tabId)}
				/>
			)}
		</main>
	);
}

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
	return <DocEditor images={images} doc={doc} version={1} editable={false} label={`Text of ${data.item.name}`} />;
}

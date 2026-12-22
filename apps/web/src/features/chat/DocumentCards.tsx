import type { ChatBody, DriveItem, ResolvedLink } from "@asterra/contracts";
import { type AnchorHTMLAttributes, lazy, type ReactNode, Suspense, useLayoutEffect, useMemo, useState } from "react";
import { Icon } from "../../lib/icons.tsx";
import { Link } from "../../lib/router.tsx";
import { AUDIENCE_ICONS, AUDIENCE_NAMES } from "../drive/generalAccess.ts";
import { canShare, itemIcon, kindName } from "../drive/model.ts";
import { type DocumentRef, documentRef, messageDocuments } from "./documentLinks.ts";
import { type DocumentLinksValue, useDocument, useDocumentLinks } from "./useDocumentLinks.ts";

// The links of a message. A link to a document of this Asterra shows its name in the text, and a card under the
// text. The card tells where the document is and who can open it. A reader without access sees a lock, and
// never the name: the server does not send it.

const ShareDialog = lazy(() => import("../drive/ShareDialog.tsx").then((module) => ({ default: module.ShareDialog })));

/** The name of a document that the reader cannot open. It says the kind only, which the address also shows. */
const SECURED: Record<DocumentRef["kind"], string> = {
	doc: "Secured document",
	sheet: "Secured sheet",
	folder: "Secured folder",
};

type AnchorProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & {
	document: DocumentRef;
	links: DocumentLinksValue;
};

/** A link to the page of a document: in a new tab, or in place of the page in the Asterra app. */
function DocumentAnchor({ document, links, ...props }: AnchorProps) {
	if (links.inPlace) return <Link {...props} to={document.path} />;
	return <a {...props} href={document.path} target="_blank" rel="noopener noreferrer" />;
}

/** The name of a document as a link in the text. Before the answer of the server, it shows the address. */
function DocumentChip({
	document,
	links,
	address,
}: {
	document: DocumentRef;
	links: DocumentLinksValue;
	address: string;
}) {
	const link = useDocument(links.store, document);
	if (link === null) {
		return (
			<DocumentAnchor document={document} links={links} className="chat-link">
				{address}
			</DocumentAnchor>
		);
	}
	const { item } = link;
	return (
		<DocumentAnchor
			document={document}
			links={links}
			className={item ? "chat-document" : "chat-document chat-document-secured"}
			title={item ? item.name : "You do not have access"}
		>
			<Icon name={item ? itemIcon(item) : "lock"} size={16} />
			<span className="chat-document-name">{item ? item.name : SECURED[document.kind]}</span>
		</DocumentAnchor>
	);
}

/**
 * A link in the text of a message. `text` is the text that the author gave to the link, or the address. A link to
 * a document shows the name of the document in place of its address, and keeps a text that the author wrote.
 * `children` is the text with its other marks.
 */
export function MessageLink({ href, text, children = text }: { href: string; text: string; children?: ReactNode }) {
	const links = useDocumentLinks();
	const document = links && documentRef(href, links.origin);
	if (links && document) {
		if (text === href) return <DocumentChip document={document} links={links} address={text} />;
		return (
			<DocumentAnchor document={document} links={links} className="chat-link">
				{children}
			</DocumentAnchor>
		);
	}
	// The link opens in a new tab, with no access to this page.
	return (
		<a href={href} target="_blank" rel="noopener noreferrer nofollow" className="chat-link">
			{children}
		</a>
	);
}

/** The place of a document that the reader can open: the kind, and the shared drive. */
function placeText(link: ResolvedLink & { item: DriveItem }): string {
	const kind = kindName(link.item);
	return link.drive_name === null ? kind : `${kind} in ${link.drive_name}`;
}

function DocumentCard({
	document,
	links,
	onResize,
}: {
	document: DocumentRef;
	links: DocumentLinksValue;
	onResize?: (() => void) | undefined;
}) {
	const link = useDocument(links.store, document);
	const [sharing, setSharing] = useState<DriveItem | null>(null);
	const shows = link !== null;
	// The card comes after the message, so the list keeps its place, as for a picture that gets its size.
	// biome-ignore lint/correctness/useExhaustiveDependencies: only the new card changes the height of the row.
	useLayoutEffect(() => {
		if (shows) onResize?.();
	}, [shows]);
	if (link === null) return null;
	const { item } = link;
	if (item === null) {
		return (
			<li className="chat-document-card chat-document-card-secured">
				<span className="chat-document-tile">
					<Icon name="lock" size={20} />
				</span>
				<div className="chat-document-text">
					<p className="chat-document-title">{SECURED[document.kind]}</p>
					<p className="chat-document-detail">
						You do not have access. Ask the person who sent the link to share it with you.
					</p>
				</div>
			</li>
		);
	}
	return (
		<li className="chat-document-card">
			<span className={`chat-document-tile chat-document-tile-${item.kind}`}>
				<Icon name={itemIcon(item)} size={20} />
			</span>
			<div className="chat-document-text">
				<p className="chat-document-title">
					<DocumentAnchor document={document} links={links}>
						{item.name}
					</DocumentAnchor>
				</p>
				<p className="chat-document-detail">
					<span>{placeText({ ...link, item })}</span>
					{link.audience && (
						<span className="chat-document-audience">
							<Icon name={AUDIENCE_ICONS[link.audience]} size={14} />
							{AUDIENCE_NAMES[link.audience]}
						</span>
					)}
				</p>
			</div>
			{links.canShare && canShare(item) && (
				<button
					type="button"
					className="button button-small"
					aria-label={`Share ${item.name}`}
					onClick={() => setSharing(item)}
				>
					Share
				</button>
			)}
			{sharing && (
				<Suspense fallback={null}>
					<ShareDialog
						item={sharing}
						onClose={() => setSharing(null)}
						onChanged={() => links.store.refresh(document.key)}
					/>
				</Suspense>
			)}
		</li>
	);
}

/** The documents that a message links to, as cards. */
export function DocumentCards({
	body,
	text,
	onResize,
}: {
	body: ChatBody | undefined;
	text: string;
	onResize?: (() => void) | undefined;
}) {
	const links = useDocumentLinks();
	const origin = links?.origin;
	const documents = useMemo(
		() => (origin === undefined ? [] : messageDocuments(body, text, origin)),
		[body, text, origin],
	);
	if (!links || documents.length === 0) return null;
	return (
		<ul className="chat-document-cards" aria-label="Documents">
			{documents.map((document) => (
				<DocumentCard key={document.key} document={document} links={links} onResize={onResize} />
			))}
		</ul>
	);
}

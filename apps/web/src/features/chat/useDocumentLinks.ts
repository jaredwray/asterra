import type { ResolvedLink } from "@asterra/contracts";
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { api } from "../../lib/api.ts";
import { nativeBridge } from "../../lib/nativeBridge.ts";
import { createDocumentLinks, type DocumentLinks, type DocumentRef, FRESH_MS } from "./documentLinks.ts";

/** The documents of the links for the views of one page. */
export interface DocumentLinksValue {
	store: DocumentLinks;
	/** The origin of this Asterra. A link to a different origin is not a document. */
	origin: string;
	/** True when a document opens in place of the page. False opens it in a new tab. */
	inPlace: boolean;
	/** True when the page can open the share dialog. The page of a call has no session for it. */
	canShare: boolean;
}

const DocumentLinksContext = createContext<DocumentLinksValue | null>(null);

export const DocumentLinksProvider = DocumentLinksContext.Provider;

/**
 * The documents of the links for one visit of Chat, or of the chat of a call (`inCall`). In a browser, a document
 * opens in a new tab, and the chat stays. The Asterra app sends each new tab to the browser of the system, so
 * there a document opens in the page. It never does so in a call: the call would end.
 */
export function useDocumentLinksStore(inCall = false): DocumentLinksValue {
	const [store] = useState(() => createDocumentLinks((input) => api.call("drive.resolve_links", input)));
	useEffect(() => {
		store.setActive(true);
		// The access to a document can change while its card shows.
		const recheck = () => {
			if (document.visibilityState === "visible") store.recheck();
		};
		const timer = window.setInterval(recheck, FRESH_MS);
		window.addEventListener("focus", recheck);
		document.addEventListener("visibilitychange", recheck);
		return () => {
			window.clearInterval(timer);
			window.removeEventListener("focus", recheck);
			document.removeEventListener("visibilitychange", recheck);
			store.setActive(false);
		};
	}, [store]);
	return useMemo(
		() => ({
			store,
			origin: window.location.origin,
			inPlace: !inCall && nativeBridge() !== null,
			canShare: !inCall,
		}),
		[store, inCall],
	);
}

/** The documents of the links, or null on a page without a store: each link is then a plain link. */
export function useDocumentLinks(): DocumentLinksValue | null {
	return useContext(DocumentLinksContext);
}

/** What the reader can see of a document, or null while nobody knows. A view that shows asks for it. */
export function useDocument(store: DocumentLinks, ref: DocumentRef): ResolvedLink | null {
	const { key } = ref;
	useEffect(() => store.want(key), [store, key]);
	const get = () => store.get(key);
	return useSyncExternalStore(store.subscribe, get, get);
}

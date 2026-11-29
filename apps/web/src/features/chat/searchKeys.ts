import { useEffect, useLayoutEffect, useRef } from "react";

/**
 * Calls `onSearch` for Ctrl+F and ⌘F, the keys that open the search of Chat. A search of the browser finds
 * only the messages that show, so Chat takes these keys. While a dialog is open, the keys stay with the
 * browser. `null` takes no key: a different part of the page handles them.
 */
export function useSearchKeys(onSearch: (() => void) | null): void {
	const handler = useRef(onSearch);

	useEffect(() => {
		handler.current = onSearch;
	});

	const active = onSearch !== null;
	// A layout effect: the listener is there before the browser shows the page. With `useEffect`, a key in the
	// short time after the page showed had no listener, and the browser opened its own search.
	useLayoutEffect(() => {
		if (!active) return;
		function onKeyDown(event: KeyboardEvent) {
			if (event.defaultPrevented || event.altKey || event.shiftKey || event.isComposing) return;
			if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "f") return;
			if (document.querySelector("dialog[open]")) return;
			event.preventDefault();
			handler.current?.();
		}
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [active]);
}

import { useEffect } from "react";

// The on-screen keyboard of a phone. Android makes the page smaller above the keyboard
// (`interactive-widget=resizes-content` in index.html). Safari on iOS does not: the keyboard covers the
// bottom of the page, and Safari moves the full page up to show the field. The header and the first rows
// of the page then go out of view. Here the shell gets the height of the part that shows, and the page
// stays at its top.

/** The custom property on `<html>` with the height that shows. The shell uses it for its height (styles.css). */
const VISIBLE_HEIGHT = "--visible-height";

/** A smaller difference is the fraction of a pixel, not a keyboard. */
const COVER_PX = 1;

/** A larger scale is a pinch zoom. The person then moves the visible part, and the browser shows the text cursor. */
const ZOOM_SCALE = 1.01;

/** The space between the text cursor and the keyboard. */
const CURSOR_SPACE_PX = 12;

/**
 * The height of the page that shows above the keyboard, in CSS pixels. Null when nothing covers the page.
 * A pinch zoom also makes the visual viewport smaller. `scale` removes the zoom from the height.
 */
function visibleHeight(layoutHeight: number, viewport: { height: number; scale: number }): number | null {
	const visible = viewport.height * viewport.scale;
	return layoutHeight - visible > COVER_PX ? visible : null;
}

/** The box of the text cursor in the field with the focus. Null when the page cannot tell its position. */
function cursorBox(focused: Element): DOMRect | null {
	if (!(focused instanceof HTMLElement) || !focused.isContentEditable) return focused.getBoundingClientRect();
	// An editor can be higher than the screen, so its own box does not show where the cursor is.
	const selection = getSelection();
	if (!selection || selection.rangeCount === 0) return null;
	const box = selection.getRangeAt(0).getBoundingClientRect();
	// A cursor in an empty line has no box in some browsers. The editor then shows the cursor at the next key.
	return box.height > 0 ? box : null;
}

/** Scrolls the page areas around the field with the focus, until the text cursor shows above `bottom`. */
function showCursor(focused: Element, bottom: number): void {
	const box = cursorBox(focused);
	if (!box) return;
	let hidden = box.bottom + CURSOR_SPACE_PX - bottom;
	for (let area = focused.parentElement; area && hidden > 0; area = area.parentElement) {
		const overflow = getComputedStyle(area).overflowY;
		if (overflow !== "auto" && overflow !== "scroll") continue;
		const before = area.scrollTop;
		area.scrollTop = before + hidden;
		hidden -= area.scrollTop - before;
	}
}

/**
 * Keeps the shell above the on-screen keyboard. Call it in the shell: the pages outside the shell scroll
 * with the document, and the browser shows their fields.
 */
export function useKeyboardViewport(): void {
	useEffect(() => {
		const viewport = window.visualViewport;
		if (!viewport) return;
		const html = document.documentElement;

		/** The field with the focus, if it is in the shell. A modal dialog has its own size, and the browser shows its fields. */
		const shellFocus = (): Element | null => {
			const focused = document.activeElement;
			return focused && focused !== document.body && !focused.closest("dialog") ? focused : null;
		};

		/**
		 * Moves the page back to its top. Safari moves the page up before it tells the new size. With a pinch
		 * zoom, the page stays where the person moved it.
		 */
		const stayAtTop = (): void => {
			if (!html.style.getPropertyValue(VISIBLE_HEIGHT) || !shellFocus() || viewport.scale > ZOOM_SCALE) return;
			if (window.scrollY !== 0 || viewport.offsetTop !== 0) window.scrollTo(0, 0);
		};

		const resize = (): void => {
			const visible = visibleHeight(html.clientHeight, viewport);
			if (visible === null) {
				html.style.removeProperty(VISIBLE_HEIGHT);
				return;
			}
			html.style.setProperty(VISIBLE_HEIGHT, `${visible}px`);
			stayAtTop();
			// The shell is now smaller, so a field near the end of a page can be below its scroll area.
			const focused = shellFocus();
			if (focused && viewport.scale <= ZOOM_SCALE) showCursor(focused, visible);
		};

		viewport.addEventListener("resize", resize);
		viewport.addEventListener("scroll", stayAtTop);
		resize();
		return () => {
			viewport.removeEventListener("resize", resize);
			viewport.removeEventListener("scroll", stayAtTop);
			html.style.removeProperty(VISIBLE_HEIGHT);
		};
	}, []);
}

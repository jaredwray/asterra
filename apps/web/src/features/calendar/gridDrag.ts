import {
	type PointerEvent as ReactPointerEvent,
	type RefObject,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import type { MinuteRange } from "./model.ts";

/** A drag starts after the pointer moved this many pixels, so a click stays a click. */
const DRAG_START_PX = 4;

/** A drag in the grid of the week view: a new event on free time, or a new end of an event. */
export interface GridDrag extends MinuteRange {
	kind: "create" | "resize";
	day: string;
	/** The key of the event that a resize changes. Null for a new event. */
	key: string | null;
}

/** The start of a drag: the column of its day, and how the pointer gives the range. */
interface DragStart {
	kind: GridDrag["kind"];
	day: string;
	key: string | null;
	/** The column of the day. The top of the column is 00:00. */
	column: HTMLElement;
	/** The range for the pointer at `minutes` of the day. `origin` is the minutes where the press was. */
	range: (minutes: number, origin: number) => MinuteRange;
	/** Called when the person releases the pointer after a drag. */
	done: (range: MinuteRange) => void;
}

/**
 * The drags of the grid of the week view. A press with a mouse or a pen starts one, and the page then follows the
 * pointer on the window, also outside the column. Escape stops a drag with no change. A touch scrolls the
 * grid, so it starts no drag.
 *
 * `dragged` tells a click handler that the click is the end of a drag: such a click does nothing.
 */
export function useGridDrag(scroller: RefObject<HTMLElement | null>, minutePx: number) {
	const [drag, setDrag] = useState<GridDrag | null>(null);
	const moved = useRef(false);
	const stop = useRef<(() => void) | null>(null);

	useEffect(() => () => stop.current?.(), []);

	const begin = useCallback(
		(press: ReactPointerEvent, { kind, day, key, column, range, done }: DragStart) => {
			moved.current = false;
			if (press.pointerType === "touch" || press.button !== 0) return;
			stop.current?.();
			const { pointerId, clientY: pressY } = press;
			const minutesAt = (clientY: number) => (clientY - column.getBoundingClientRect().top) / minutePx;
			const origin = minutesAt(pressY);
			const box = scroller.current;
			let clientY = pressY;
			let current: GridDrag | null = null;

			const update = () => {
				if (current === null && Math.abs(clientY - pressY) < DRAG_START_PX) return;
				moved.current = true;
				const next = range(minutesAt(clientY), origin);
				if (current && next.start === current.start && next.end === current.end) return;
				current = { kind, day, key, ...next };
				setDrag(current);
			};
			const end = (commit: boolean) => {
				stop.current?.();
				if (commit && current) done(current);
			};
			const onMove = (event: PointerEvent) => {
				if (event.pointerId !== pointerId) return;
				clientY = event.clientY;
				update();
			};
			const onUp = (event: PointerEvent) => {
				if (event.pointerId === pointerId) end(event.type === "pointerup");
			};
			const onKey = (event: KeyboardEvent) => {
				if (event.key !== "Escape" || current === null) return;
				// Escape stops the drag only: it does not also close a drawer or a menu.
				event.preventDefault();
				event.stopPropagation();
				end(false);
			};
			stop.current = () => {
				stop.current = null;
				window.removeEventListener("pointermove", onMove);
				window.removeEventListener("pointerup", onUp);
				window.removeEventListener("pointercancel", onUp);
				window.removeEventListener("keydown", onKey, true);
				box?.removeEventListener("scroll", update);
				setDrag(null);
			};
			window.addEventListener("pointermove", onMove);
			window.addEventListener("pointerup", onUp);
			window.addEventListener("pointercancel", onUp);
			window.addEventListener("keydown", onKey, true);
			// The wheel moves the grid below a pointer that stays in its place: the range follows the grid.
			box?.addEventListener("scroll", update);
		},
		[scroller, minutePx],
	);

	/** True from the first move of a drag to the next press. */
	const dragged = useCallback(() => moved.current, []);
	return { drag, begin, dragged };
}

"use client";

import { type KeyboardEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import type { Shot } from "../content/home.ts";
import { PauseIcon, PlayIcon } from "./icons.tsx";
import styles from "./MediaTabs.module.css";
import { ScreenshotFrame } from "./ScreenshotFrame.tsx";

export type MediaItem = { id: string; label: string; shot: Shot };

type MediaTabsProps = {
	/** The accessible name of the tab list. */
	label: string;
	items: readonly MediaItem[];
	sizes: string;
	/** Show the next tab after this time. Off when not set, and off when the reader asks for reduced motion. */
	autoAdvanceMs?: number;
	/** The first picture is the largest picture of the first view. */
	priority?: boolean;
	/** Where the tabs are: above the picture (the product tour) or below it (a feature row). */
	placement?: "top" | "bottom";
};

/**
 * Real screenshots behind WAI-ARIA tabs. The pictures cross-fade. The tour advances by itself, with a Pause
 * button, and stops on hover, on focus, when it is off the screen, and when the page is hidden.
 */
export function MediaTabs({ label, items, sizes, autoAdvanceMs, priority = false, placement = "top" }: MediaTabsProps) {
	const baseId = useId();
	const rootRef = useRef<HTMLDivElement>(null);
	const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
	const [active, setActive] = useState(0);
	const [playing, setPlaying] = useState(false);
	const [hovered, setHovered] = useState(false);
	const [focused, setFocused] = useState(false);
	const [onScreen, setOnScreen] = useState(true);
	const [pageVisible, setPageVisible] = useState(true);
	// The other pictures load after the page has loaded, so they do not slow down the first picture.
	const [primed, setPrimed] = useState(false);

	const canAdvance = autoAdvanceMs !== undefined && items.length > 1;
	const running = canAdvance && playing && !hovered && !focused && onScreen && pageVisible;

	useEffect(() => {
		if (!canAdvance) return;
		setPlaying(!window.matchMedia("(prefers-reduced-motion: reduce)").matches);
	}, [canAdvance]);

	useEffect(() => {
		if (document.readyState === "complete") {
			setPrimed(true);
			return;
		}
		const onLoad = () => setPrimed(true);
		window.addEventListener("load", onLoad, { once: true });
		return () => window.removeEventListener("load", onLoad);
	}, []);

	useEffect(() => {
		if (!canAdvance) return;
		const root = rootRef.current;
		// No threshold: the first view of the page shows the tabs and only the top of the picture, and the tour
		// must run there.
		const observer = new IntersectionObserver(([entry]) => setOnScreen(entry?.isIntersecting ?? true));
		if (root) observer.observe(root);
		const onVisibility = () => setPageVisible(document.visibilityState === "visible");
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			observer.disconnect();
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}, [canAdvance]);

	// `active` is a dependency: each change of the tab starts a new timer, and the progress line starts again
	// at the same time.
	useEffect(() => {
		if (!running || autoAdvanceMs === undefined) return;
		const timer = window.setTimeout(() => setActive((active + 1) % items.length), autoAdvanceMs);
		return () => window.clearTimeout(timer);
	}, [running, autoAdvanceMs, items.length, active]);

	const select = useCallback((index: number, moveFocus: boolean) => {
		setActive(index);
		if (moveFocus) tabRefs.current[index]?.focus();
	}, []);

	const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
		const last = items.length - 1;
		const keys: Record<string, number> = {
			ArrowRight: active === last ? 0 : active + 1,
			ArrowLeft: active === 0 ? last : active - 1,
			Home: 0,
			End: last,
		};
		const next = keys[event.key];
		if (next === undefined) return;
		event.preventDefault();
		setPlaying(false);
		select(next, true);
	};

	const tabs = (
		<div className={styles.bar}>
			<div className={styles.tablist} role="tablist" aria-label={label}>
				{items.map((item, index) => {
					const selected = index === active;
					return (
						<button
							key={item.id}
							ref={(node) => {
								tabRefs.current[index] = node;
							}}
							id={`${baseId}-tab-${item.id}`}
							className={styles.tab}
							type="button"
							role="tab"
							aria-selected={selected}
							aria-controls={`${baseId}-panel-${item.id}`}
							tabIndex={selected ? 0 : -1}
							onClick={() => {
								setPlaying(false);
								select(index, false);
							}}
							onKeyDown={onKeyDown}
						>
							{item.label}
							{selected && running ? (
								<span
									key={active}
									className={styles.progress}
									style={{ animationDuration: `${autoAdvanceMs}ms` }}
									aria-hidden="true"
								/>
							) : null}
						</button>
					);
				})}
			</div>
			{canAdvance ? (
				<button
					className={styles.pause}
					type="button"
					aria-label={playing ? "Pause the tour" : "Play the tour"}
					onClick={() => setPlaying((value) => !value)}
				>
					{playing ? <PauseIcon size={18} /> : <PlayIcon size={18} />}
				</button>
			) : null}
		</div>
	);

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: hover and focus only pause the tour. They do no action.
		<div
			ref={rootRef}
			className={[styles.root, placement === "bottom" ? styles.bottom : ""].join(" ")}
			onMouseEnter={() => setHovered(true)}
			onMouseLeave={() => setHovered(false)}
			onFocus={() => setFocused(true)}
			onBlur={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
			}}
		>
			{items.length > 1 ? tabs : null}
			<div className={styles.stage}>
				{items.map((item, index) => {
					const selected = index === active;
					return (
						<div
							key={item.id}
							id={`${baseId}-panel-${item.id}`}
							className={styles.panel}
							{...(items.length > 1 ? { role: "tabpanel", "aria-labelledby": `${baseId}-tab-${item.id}` } : {})}
							data-active={selected || undefined}
							inert={!selected}
						>
							{selected || primed ? (
								<ScreenshotFrame
									name={item.shot.name}
									alt={item.shot.alt}
									sizes={sizes}
									priority={priority && index === 0}
								/>
							) : null}
						</div>
					);
				})}
			</div>
		</div>
	);
}

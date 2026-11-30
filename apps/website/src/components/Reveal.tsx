"use client";

import { useEffect } from "react";

/**
 * Shows each element with data-reveal when it enters the screen, one time. public/theme-init.js turns the effect
 * on only when the reader allows motion. With no script, the CSS shows all content at once.
 */
export function Reveal() {
	useEffect(() => {
		const root = document.documentElement;
		if (root.dataset.motion !== "on") return;
		const elements = document.querySelectorAll<HTMLElement>("[data-reveal]:not([data-visible])");
		const observer = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					if (!entry.isIntersecting) continue;
					(entry.target as HTMLElement).dataset.visible = "";
					observer.unobserve(entry.target);
				}
			},
			{ rootMargin: "0px 0px -8% 0px" },
		);
		for (const element of elements) observer.observe(element);
		return () => observer.disconnect();
	}, []);
	return null;
}

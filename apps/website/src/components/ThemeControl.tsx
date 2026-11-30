"use client";

import { useEffect, useId, useState } from "react";
import styles from "./ThemeControl.module.css";

type Mode = "system" | "light" | "dark";
const MODES: readonly { value: Mode; label: string }[] = [
	{ value: "system", label: "System" },
	{ value: "light", label: "Light" },
	{ value: "dark", label: "Dark" },
];

/** The key of the theme choice. The docs and the changelog (docula) use the same key, so all pages agree. */
function storageKey(): string {
	return `docula:theme:${window.location.host}`;
}

/** System, Light or Dark. The choice is the only value that the site keeps in the browser. */
export function ThemeControl() {
	const name = useId();
	const [mode, setMode] = useState<Mode>("system");

	useEffect(() => {
		try {
			const saved = window.localStorage.getItem(storageKey());
			if (saved === "light" || saved === "dark") setMode(saved);
		} catch {
			// Storage is not available.
		}
	}, []);

	const choose = (next: Mode) => {
		setMode(next);
		const root = document.documentElement;
		if (next === "system") delete root.dataset.theme;
		else root.dataset.theme = next;
		try {
			window.localStorage.setItem(storageKey(), next);
		} catch {
			// Storage is not available. The choice applies to this page only.
		}
	};

	return (
		<fieldset className={styles.group}>
			<legend className="visually-hidden">Theme</legend>
			{MODES.map((option) => (
				<label key={option.value} className={styles.option}>
					<input
						className="visually-hidden"
						type="radio"
						name={name}
						value={option.value}
						checked={mode === option.value}
						onChange={() => choose(option.value)}
					/>
					<span>{option.label}</span>
				</label>
			))}
		</fieldset>
	);
}

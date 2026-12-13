"use client";

import { useEffect, useState } from "react";
import styles from "./DownloadView.module.css";

/** A button that copies a text. It shows only when a script runs: with no script, the reader selects the text. */
export function CopyButton({ text, label }: { text: string; label: string }) {
	const [ready, setReady] = useState(false);
	const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
	useEffect(() => setReady(typeof navigator.clipboard?.writeText === "function"), []);
	if (!ready) return null;
	const copy = () => {
		navigator.clipboard.writeText(text).then(
			() => setState("copied"),
			() => setState("failed"),
		);
	};
	return (
		<>
			<button type="button" className={styles.copy} aria-label={label} onClick={copy}>
				Copy
			</button>
			<span className={styles.copyState} role="status">
				{state === "copied" ? "Copied" : state === "failed" ? "Not copied" : ""}
			</span>
		</>
	);
}

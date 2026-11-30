"use client";

import { useEffect, useRef, useState } from "react";
import styles from "./CodeCard.module.css";
import { CheckIcon, CopyIcon } from "./icons.tsx";

type CodeCardProps = {
	title: string;
	code: string;
	/** The accessible name of the Copy button. */
	copyLabel: string;
};

/** A block of commands with a Copy button. The button shows only when the Clipboard API exists. */
export function CodeCard({ title, code, copyLabel }: CodeCardProps) {
	const [canCopy, setCanCopy] = useState(false);
	const [copied, setCopied] = useState(false);
	const timer = useRef<number | undefined>(undefined);

	useEffect(() => {
		setCanCopy(typeof navigator !== "undefined" && Boolean(navigator.clipboard?.writeText));
		return () => window.clearTimeout(timer.current);
	}, []);

	const copy = async () => {
		try {
			await navigator.clipboard.writeText(code);
			setCopied(true);
			window.clearTimeout(timer.current);
			timer.current = window.setTimeout(() => setCopied(false), 2000);
		} catch {
			// The browser refused. The reader can still select the text.
		}
	};

	return (
		<figure className={styles.card}>
			<figcaption className={styles.bar}>
				<span className={styles.dots} aria-hidden="true">
					<span />
					<span />
					<span />
				</span>
				<span className={styles.title}>{title}</span>
				{canCopy ? (
					<button className={styles.copy} type="button" onClick={copy} aria-label={copyLabel}>
						{copied ? <CheckIcon size={16} /> : <CopyIcon size={16} />}
						<span aria-hidden="true">{copied ? "Copied" : "Copy"}</span>
					</button>
				) : null}
			</figcaption>
			<pre className={styles.pre}>
				<code>{code}</code>
			</pre>
			<span className="visually-hidden" aria-live="polite">
				{copied ? "Copied" : ""}
			</span>
		</figure>
	);
}

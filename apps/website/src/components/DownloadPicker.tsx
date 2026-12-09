"use client";

import { useEffect, useState } from "react";
import { ARCH_LABEL, kindLabel, OS_LABEL, sizeLabel } from "../download/labels.ts";
import type { DownloadFile } from "../download/manifest.ts";
import { type BrowserFacts, detectPlatform, pickInstallers } from "../download/platform.ts";
import { buttonStyles } from "./Button.tsx";
import styles from "./DownloadView.module.css";

type UserAgentData = {
	platform?: string;
	getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string }>;
};

/** Reads the facts of the browser. Chromium browsers give the platform and the arch; the others give the UA string. */
async function browserFacts(): Promise<BrowserFacts> {
	const data = (navigator as Navigator & { userAgentData?: UserAgentData }).userAgentData;
	let uaArch: string | undefined;
	try {
		uaArch = (await data?.getHighEntropyValues?.(["architecture"]))?.architecture;
	} catch {
		uaArch = undefined;
	}
	return {
		userAgent: navigator.userAgent,
		uaPlatform: data?.platform,
		uaArch,
		maxTouchPoints: navigator.maxTouchPoints,
	};
}

/**
 * The primary buttons for the computer of the reader. The server renders a short text in their place, so with no
 * script, or for a phone, the page shows the list of files below.
 */
export function DownloadPicker({ files, version }: { files: DownloadFile[]; version: string }) {
	const [picked, setPicked] = useState<DownloadFile[] | null>(null);

	useEffect(() => {
		let live = true;
		void browserFacts().then((facts) => {
			if (live) setPicked(pickInstallers(files, detectPlatform(facts)));
		});
		return () => {
			live = false;
		};
	}, [files]);

	if (!picked || picked.length === 0) {
		return <p className={styles.pickHint}>Select the file for your computer in the list below.</p>;
	}
	return (
		<div className={styles.picker}>
			{picked.map((file) => (
				<a
					key={file.name}
					className={`${buttonStyles.button} ${buttonStyles.primary} ${buttonStyles.lg}`}
					href={`/download/${version}/${file.name}`}
					download
				>
					Download for {OS_LABEL[file.os]}
					<span className={styles.pickDetail}>
						{kindLabel(file)}, {ARCH_LABEL[file.arch]}, {sizeLabel(file.size)}
					</span>
				</a>
			))}
		</div>
	);
}

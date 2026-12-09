import { useEffect, useRef, useState } from "react";
import { errorText, type LockStatus, type Native } from "../native.ts";

/** The lock screen. Unlock asks the operating system for a biometric or the device credential. */
export function LockScreen({ native, onUnlocked }: { native: Native; onUnlocked(status: LockStatus): void }) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const button = useRef<HTMLButtonElement>(null);
	useEffect(() => button.current?.focus(), []);
	return (
		<main className="lock">
			<h1>Asterra is locked</h1>
			<p className="hint">Unlock to see your workspaces.</p>
			{error && (
				<p className="error" role="alert">
					{error}
				</p>
			)}
			<button
				ref={button}
				type="button"
				className="button button-primary"
				disabled={busy}
				onClick={async () => {
					setBusy(true);
					setError("");
					try {
						const status = await native.lockUnlock();
						if (status.state === "locked") setError("The app is still locked. Try again.");
						else onUnlocked(status);
					} catch (reason) {
						setError(errorText(reason));
					} finally {
						setBusy(false);
					}
				}}
			>
				{busy ? "Unlocking…" : "Unlock"}
			</button>
		</main>
	);
}

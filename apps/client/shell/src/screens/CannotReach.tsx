import { useEffect, useState } from "react";
import { errorText, type Native, type WorkspaceView } from "../native.ts";

/**
 * "Cannot reach <workspace>": a workspace did not load, and the device has no saved app for it. The shell shows
 * this screen in the place of the error page of the webview. **Try again** opens the workspace again, and the app
 * loads its page again.
 */
export function CannotReach({ native, id }: { native: Native; id: string }) {
	const [workspace, setWorkspace] = useState<WorkspaceView | null | undefined>(undefined);
	const [error, setError] = useState("");

	useEffect(() => {
		let stopped = false;
		void native.workspacesList().then(
			(list) => {
				if (!stopped) setWorkspace(list.find((item) => item.id === id) ?? null);
			},
			(reason) => {
				if (!stopped) setError(errorText(reason));
			},
		);
		return () => {
			stopped = true;
		};
	}, [native, id]);

	async function tryAgain() {
		setError("");
		try {
			await native.workspaceOpen(id);
		} catch (reason) {
			setError(errorText(reason));
		}
	}

	if (workspace === undefined && !error) return null;
	return (
		<section aria-labelledby="unreachable-title">
			<h2 id="unreachable-title">
				{workspace ? `Cannot reach ${workspace.display_name}` : "This workspace is not in the list"}
			</h2>
			{workspace && (
				<p>
					The app cannot connect to {workspace.host}. Examine the network connection of this device, then try again.
				</p>
			)}
			{error && (
				<p className="error" role="alert">
					{error}
				</p>
			)}
			<div className="actions">
				{workspace && (
					<button type="button" className="button button-primary" onClick={() => void tryAgain()}>
						Try again
					</button>
				)}
				<a className="button" href="#/">
					Back to the workspaces
				</a>
			</div>
		</section>
	);
}

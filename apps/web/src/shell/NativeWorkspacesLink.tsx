import { nativeBridge } from "../lib/nativeBridge.ts";

/**
 * A **Workspaces** button for a page with no shell: the sign-in page and the error page. It shows only in the
 * Asterra app. After a switch from the workspace rail, the window of the caller hides. If the target shows one of
 * these pages, the page has no rail and no account menu. This button opens the workspace list of the app
 * (`apps/client/README.md` › F17).
 */
export function NativeWorkspacesLink() {
	const bridge = nativeBridge();
	if (!bridge) return null;
	return (
		<p className="native-workspaces-link">
			<button type="button" className="link-button" onClick={() => void bridge.showWorkspaces().catch(() => {})}>
				Workspaces
			</button>
		</p>
	);
}

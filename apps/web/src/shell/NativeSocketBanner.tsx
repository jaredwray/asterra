import { useEffect, useState } from "react";
import { nativeBridge } from "../lib/nativeBridge.ts";
import { onPrincipalReplaced, principalSocketReplaced, retryPrincipalSocket } from "../lib/principalSocket.ts";

/** True in the Asterra app when the server closed the events socket of this page because too many are open. */
export function useNativeSocketReplaced(): boolean {
	const [replaced, setReplaced] = useState(() => nativeBridge() !== null && principalSocketReplaced());
	useEffect(() => {
		if (!nativeBridge()) return;
		setReplaced(principalSocketReplaced());
		return onPrincipalReplaced(setReplaced);
	}, []);
	return replaced;
}

/**
 * The notice of the Asterra app when the events socket of the workspace closed: the person opened too many
 * Asterra tabs and windows (`EVENTS_SOCKET_CLOSE.replaced`). The desktop notifications of the app need the socket.
 */
export function NativeSocketBanner() {
	return (
		<p className="app-banner" role="status">
			Asterra is open in too many tabs, so this window gets no notifications. Close a different tab, then try again.{" "}
			<button type="button" className="link-button" onClick={retryPrincipalSocket}>
				Try again
			</button>
		</p>
	);
}

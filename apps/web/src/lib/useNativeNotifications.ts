import { useEffect } from "react";
import { api } from "./api.ts";
import { nativeBridge, onNativeOpen } from "./nativeBridge.ts";
import { NATIVE_NOTIFICATIONS_KEY, startNativeNotifications } from "./nativeNotifications.ts";
import { onPrincipalEvent } from "./principalSocket.ts";
import { navigate } from "./router.tsx";

/** True when the person turned off the notifications of the Asterra app on this device. */
export function nativeNotificationsOff(): boolean {
	try {
		return localStorage.getItem(NATIVE_NOTIFICATIONS_KEY) === "off";
	} catch {
		return false;
	}
}

/**
 * In the Asterra app: shows desktop notifications, and opens the path of a notification that the person clicked.
 * In a browser it does nothing.
 */
export function useNativeNotifications(account: string): void {
	useEffect(() => {
		const bridge = nativeBridge();
		if (!bridge) return;
		const stop = startNativeNotifications({
			bridge,
			account,
			call: api.call,
			onEvent: onPrincipalEvent,
			disabled: nativeNotificationsOff,
		});
		const stopOpen = onNativeOpen((path) => navigate(path));
		return () => {
			stop();
			stopOpen();
		};
	}, [account]);
}

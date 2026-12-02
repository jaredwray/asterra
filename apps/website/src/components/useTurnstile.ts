"use client";

import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { loadTurnstile } from "../lib/turnstile-client.ts";

/**
 * Renders a Turnstile widget in `container` when `siteKey` is set and `active` is true. Returns the current token
 * (empty until the check passes), a reset function, and an error flag when the script did not load.
 */
export function useTurnstile(
	container: RefObject<HTMLDivElement | null>,
	siteKey: string | null,
	action: string,
	active = true,
): { token: string; failed: boolean; reset: () => void } {
	const [token, setToken] = useState("");
	const [failed, setFailed] = useState(false);
	const widgetId = useRef<string | null>(null);

	useEffect(() => {
		if (!siteKey || !active || !container.current || widgetId.current) return;
		let cancelled = false;
		loadTurnstile()
			.then((turnstile) => {
				if (cancelled || !container.current) return;
				widgetId.current = turnstile.render(container.current, {
					sitekey: siteKey,
					action,
					callback: (value: string) => setToken(value),
					"expired-callback": () => setToken(""),
					"error-callback": () => setToken(""),
				});
			})
			.catch(() => setFailed(true));
		return () => {
			cancelled = true;
			if (widgetId.current) window.turnstile?.remove?.(widgetId.current);
			widgetId.current = null;
		};
	}, [container, siteKey, action, active]);

	const reset = useCallback(() => {
		setToken("");
		if (widgetId.current) window.turnstile?.reset(widgetId.current);
	}, []);
	return { token, failed, reset };
}

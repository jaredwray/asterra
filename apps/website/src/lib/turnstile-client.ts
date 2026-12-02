// The Turnstile widget in the browser. The script loads only when a form needs it, so a page makes no request to
// Cloudflare before the reader uses the form.
import { TURNSTILE_ORIGIN } from "./security-headers.ts";

export type Turnstile = {
	render: (container: HTMLElement, options: Record<string, unknown>) => string;
	reset: (widgetId: string) => void;
	remove?: (widgetId: string) => void;
};

declare global {
	interface Window {
		turnstile?: Turnstile;
	}
}

let loading: Promise<Turnstile> | null = null;

/** Loads the Turnstile script one time. */
export function loadTurnstile(): Promise<Turnstile> {
	if (window.turnstile) return Promise.resolve(window.turnstile);
	loading ??= new Promise<Turnstile>((resolve, reject) => {
		const script = document.createElement("script");
		script.src = `${TURNSTILE_ORIGIN}/turnstile/v0/api.js?render=explicit`;
		script.async = true;
		script.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("turnstile")));
		script.onerror = () => {
			loading = null;
			reject(new Error("turnstile"));
		};
		document.head.appendChild(script);
	});
	return loading;
}

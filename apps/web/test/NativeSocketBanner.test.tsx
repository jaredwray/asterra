import { EVENTS_SOCKET_CLOSE, NATIVE_BRIDGE_GLOBAL } from "@asterra/contracts";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";

// The Asterra app shows its desktop notifications from the events socket. When the server closes that socket
// because the person has too many open (`replaced`), the page in the app must say so, and must give a way to
// open it again (apps/client/README.md › Desktop notifications).

// React needs this flag to run act() outside a test framework of its own.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeSocket {
	static opened: FakeSocket[] = [];
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onclose: ((event: { code: number }) => void) | null = null;
	constructor() {
		FakeSocket.opened.push(this);
	}
	send(): void {}
	close(): void {}
}

afterEach(() => vi.unstubAllGlobals());

/** Shows the banner as the shell does. Each case gives the hook and the banner of its own copy of the modules. */
function Notice({ useReplaced, Banner }: { useReplaced: () => boolean; Banner: () => ReactNode }) {
	return useReplaced() ? <Banner /> : null;
}

/** Starts the events socket of a page and renders the notice as the shell does, in the app or in a browser. */
async function mount(inApp: boolean) {
	// The bridge lookup keeps its first answer, so each case loads the modules again, React included.
	vi.resetModules();
	FakeSocket.opened = [];
	vi.stubGlobal("WebSocket", FakeSocket);
	if (inApp) vi.stubGlobal(NATIVE_BRIDGE_GLOBAL, { v: 1, invoke: async () => null });
	const { act } = await import("react");
	const { createRoot } = await import("react-dom/client");
	const { startPrincipalSocket } = await import("../src/lib/principalSocket.ts");
	const { NativeSocketBanner, useNativeSocketReplaced } = await import("../src/shell/NativeSocketBanner.tsx");
	const host = document.createElement("div");
	document.body.replaceChildren(host);
	const stop = startPrincipalSocket();
	await act(async () => {
		createRoot(host).render(<Notice useReplaced={useNativeSocketReplaced} Banner={NativeSocketBanner} />);
	});
	return { act, host, stop };
}

it("tells the person in the app that the window gets no notifications, and opens the socket again on Try again", async () => {
	const { act, host, stop } = await mount(true);
	expect(host.textContent).toBe("");
	await act(async () => FakeSocket.opened[0]?.onclose?.({ code: EVENTS_SOCKET_CLOSE.replaced }));
	expect(host.querySelector("[role='status']")?.textContent).toContain(
		"Asterra is open in too many tabs, so this window gets no notifications.",
	);
	expect(FakeSocket.opened).toHaveLength(1);

	await act(async () => (host.querySelector("button") as HTMLButtonElement).click());
	expect(FakeSocket.opened).toHaveLength(2);
	expect(host.textContent).toBe("");
	stop();
});

it("shows no such notice in a browser", async () => {
	const { act, host, stop } = await mount(false);
	await act(async () => FakeSocket.opened[0]?.onclose?.({ code: EVENTS_SOCKET_CLOSE.replaced }));
	expect(host.textContent).toBe("");
	stop();
});

import axe from "axe-core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";
import { App } from "../src/App.tsx";
import type { AppSettings, HostCheck, LockStatus, Native, UpdateStatus, WorkspaceView } from "../src/native.ts";

// React needs this flag to run act() outside a test framework of its own.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export function workspace(id: string, host: string, nickname: string | null = null): WorkspaceView {
	return { id, origin: `https://${host}`, host, nickname, display_name: nickname ?? host };
}

export interface FakeOptions {
	workspaces?: WorkspaceView[];
	lock?: LockStatus;
	check?: HostCheck | string;
	settings?: AppSettings;
	unlock?: LockStatus | string;
	update?: UpdateStatus;
	/** A string is the refusal of `update_install`. */
	install?: string;
}

/** A fake of the Rust commands. A string answer is a refusal with that sentence, as the core sends it. */
export function fakeNative(options: FakeOptions = {}) {
	let workspaces = options.workspaces ?? [];
	let settings = options.settings ?? {
		lock_enabled: false,
		lock_after_secs: 300,
		close_to_tray: true,
		start_at_login: false,
		update_check: true,
		update_channel: "stable",
	};
	let update: UpdateStatus = options.update ?? {
		available_in_build: false,
		check: true,
		channel: "stable",
		phase: { kind: "idle" },
		notice: false,
		last_check_ms: null,
	};
	const updateListeners = new Set<() => void>();
	let lock: LockStatus = options.lock ?? { state: "disabled", supported: true };
	const lockListeners = new Set<(status: LockStatus) => void>();
	const reachListeners = new Set<(id: string) => void>();
	const answer = <T,>(value: T | string): Promise<T> =>
		typeof value === "string" ? Promise.reject(value) : Promise.resolve(value);
	const native = {
		workspacesList: vi.fn(async () => workspaces),
		workspaceCheck: vi.fn(async (_host: string) =>
			answer(options.check ?? { typed_host: "a.example", final_host: "a.example", needs_confirm: false, token: "t1" }),
		),
		workspaceAdd: vi.fn(async (_token: string, _confirmed: string | null, nickname: string | null) => {
			const added = workspace("0123456789abcdef", "a.example", nickname);
			workspaces = [...workspaces, added];
			return added;
		}),
		workspaceRemove: vi.fn(async (id: string) => {
			workspaces = workspaces.filter((item) => item.id !== id);
		}),
		workspaceRename: vi.fn(async (id: string, nickname: string | null) => {
			const found = workspaces.find((item) => item.id === id);
			if (!found) throw "This workspace is not in the list.";
			return workspace(found.id, found.host, nickname);
		}),
		workspacesReorder: vi.fn(async (ids: string[]) => {
			workspaces = ids.map((id) => workspaces.find((item) => item.id === id) as WorkspaceView);
			return workspaces;
		}),
		workspaceOpen: vi.fn(async (_id: string) => {}),
		settingsGet: vi.fn(async () => settings),
		settingsSet: vi.fn(async (next: AppSettings) => {
			settings = next;
			lock = { ...lock, state: next.lock_enabled ? "unlocked" : "disabled" };
			return settings;
		}),
		lockStatus: vi.fn(async (): Promise<LockStatus> => lock),
		lockUnlock: vi.fn(async (): Promise<LockStatus> => {
			const next = await answer<LockStatus>(options.unlock ?? { state: "unlocked", supported: true });
			lock = next;
			return next;
		}),
		lockNow: vi.fn(async (): Promise<LockStatus> => {
			lock = { ...lock, state: "locked" };
			return lock;
		}),
		appInfo: vi.fn(async () => ({ version: "0.1.0", platform: "macos" as const })),
		updateStatus: vi.fn(async (): Promise<UpdateStatus> => {
			// The core refuses the call while the app is locked.
			if (lock.state === "locked") throw "The app is locked.";
			return update;
		}),
		updateCheck: vi.fn(async (): Promise<UpdateStatus> => update),
		updateInstall: vi.fn(async (): Promise<void> => {
			if (options.install) throw options.install;
		}),
		updateLater: vi.fn(async (): Promise<UpdateStatus> => {
			update = { ...update, notice: false };
			return update;
		}),
		onUpdateChanged: vi.fn((listener: () => void) => {
			updateListeners.add(listener);
			return () => updateListeners.delete(listener);
		}),
		onLockChanged: vi.fn((listener: (status: LockStatus) => void) => {
			lockListeners.add(listener);
			return () => lockListeners.delete(listener);
		}),
		onShowList: vi.fn((_listener: () => void) => () => {}),
		onCannotReach: vi.fn((listener: (id: string) => void) => {
			reachListeners.add(listener);
			return () => reachListeners.delete(listener);
		}),
	} satisfies Native;
	return {
		native,
		/** The core changes the update state and sends `update-changed`. */
		async emitUpdate(next: UpdateStatus) {
			update = next;
			await act(async () => {
				for (const listener of updateListeners) listener();
			});
			await settle();
		},
		/** The core tells the shell that a workspace did not load. */
		async emitCannotReach(id: string) {
			await act(async () => {
				for (const listener of reachListeners) listener(id);
			});
			await settle();
		},
		/** The core tells the shell that the lock state changed. */
		async emitLock(status: LockStatus) {
			lock = status;
			await act(async () => {
				for (const listener of lockListeners) listener(status);
			});
		},
	};
}

/** Renders the shell at a hash, and waits for the first answers of the fake. */
export async function render(native: Native, hash = "#/") {
	window.location.hash = hash;
	const container = document.createElement("div");
	document.body.append(container);
	let root: Root | undefined;
	await act(async () => {
		root = createRoot(container);
		root.render(<App native={native} />);
	});
	await settle();
	return {
		container,
		unmount() {
			act(() => root?.unmount());
			container.remove();
		},
	};
}

/** Lets the promises of the fake finish, and React render. */
export async function settle() {
	for (let index = 0; index < 3; index += 1) await act(async () => {});
}

export function button(container: HTMLElement, name: string | RegExp): HTMLButtonElement {
	const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find((element) => {
		const label = element.getAttribute("aria-label") ?? element.textContent ?? "";
		return typeof name === "string" ? label === name : name.test(label);
	});
	if (!found) throw new Error(`No button ${String(name)}`);
	return found;
}

export async function click(element: HTMLElement) {
	await act(async () => element.click());
	await settle();
}

/** Types a value in an input the way React sees a change. */
export async function type(input: HTMLInputElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
	await act(async () => {
		setter?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

export async function submit(form: HTMLFormElement) {
	await act(async () => form.requestSubmit());
	await settle();
}

/** The axe violations of the rendered shell. Color contrast needs a layout, so jsdom cannot check it. */
export async function violations(container: HTMLElement) {
	const result = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
	return result.violations.map(
		(violation) => `${violation.id}: ${violation.nodes.map((node) => node.html).join(" | ")}`,
	);
}

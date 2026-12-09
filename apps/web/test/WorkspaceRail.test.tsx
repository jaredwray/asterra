import type { NativeWorkspace } from "@asterra/contracts";
import axe from "axe-core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { WorkspaceRail } from "../src/shell/WorkspaceRail.tsx";

// React needs this flag to run act() outside a test framework of its own.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENTRIES: NativeWorkspace[] = [
	{ key: "000000000000000a", name: "Work", current: false, unread: true },
	{ key: "000000000000000b", name: null, current: true, unread: false },
	{ key: "000000000000000c", name: null, current: false, unread: false },
];

async function render() {
	const host = document.createElement("div");
	document.body.replaceChildren(host);
	const onSwitch = vi.fn();
	const onAdd = vi.fn();
	await act(async () => {
		createRoot(host).render(
			<WorkspaceRail entries={ENTRIES} ownHost="own.example.com" onSwitch={onSwitch} onAdd={onAdd} />,
		);
	});
	const nav = document.querySelector("nav[aria-label='Workspaces']") as HTMLElement;
	const buttons = Array.from(nav.querySelectorAll("button"));
	return { nav, buttons, onSwitch, onAdd };
}

it("names each workspace, marks the current one and the unread one, and has no axe violation", async () => {
	const { nav, buttons } = await render();
	expect(buttons.map((button) => button.textContent)).toEqual([
		"WOWork, unread",
		"OEown.example.com",
		"3Workspace 3",
		"",
	]);
	expect(buttons.map((button) => button.getAttribute("aria-current"))).toEqual([null, "true", null, null]);
	expect(buttons[3]?.getAttribute("aria-label")).toBe("Add or manage workspaces");
	const result = await axe.run(nav);
	expect(result.violations.map((violation) => violation.id)).toEqual([]);
});

it("switches with a click, never to the current workspace, and opens the list with +", async () => {
	const { buttons, onSwitch, onAdd } = await render();
	await act(async () => {
		buttons[1]?.click();
		buttons[2]?.click();
		buttons[3]?.click();
	});
	expect(onSwitch.mock.calls).toEqual([["000000000000000c"]]);
	expect(onAdd).toHaveBeenCalledOnce();
});

it("moves the focus with the arrow keys", async () => {
	const { nav, buttons } = await render();
	buttons[0]?.focus();
	const press = (key: string) => nav.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
	await act(async () => press("ArrowDown"));
	expect(document.activeElement).toBe(buttons[1]);
	await act(async () => press("ArrowUp"));
	await act(async () => press("ArrowUp"));
	expect(document.activeElement).toBe(buttons[3]);
});

import { afterEach, describe, expect, it } from "vitest";
import type { LockStatus } from "../src/native.ts";
import { button, click, fakeNative, render, settle, submit, type, violations, workspace } from "./harness.tsx";

let cleanup: (() => void) | undefined;
afterEach(() => {
	cleanup?.();
	cleanup = undefined;
});

async function mount(...args: Parameters<typeof render>) {
	const view = await render(...args);
	cleanup = view.unmount;
	return view.container;
}

const WORK = workspace("aaaaaaaaaaaaaaaa", "work.example.com", "Work");
const LAB = workspace("bbbbbbbbbbbbbbbb", "lab.example.org");

describe("the list of workspaces", () => {
	it("opens, moves, renames and removes a workspace through the core commands", async () => {
		const { native } = fakeNative({ workspaces: [WORK, LAB] });
		const container = await mount(native);
		expect([...container.querySelectorAll(".workspace-name")].map((node) => node.textContent)).toEqual([
			"Work",
			"lab.example.org",
		]);
		expect(button(container, "Move Work up").disabled).toBe(true);

		await click(button(container, /^Work/));
		expect(native.workspaceOpen).toHaveBeenCalledWith(WORK.id);

		await click(button(container, "Move lab.example.org up"));
		expect(native.workspacesReorder).toHaveBeenCalledWith([LAB.id, WORK.id]);
		expect(container.querySelector(".workspace-name")?.textContent).toBe("lab.example.org");

		await click(button(container, "Rename Work"));
		const input = container.querySelector<HTMLInputElement>(".rename input");
		if (!input) throw new Error("No rename field");
		await type(input, "  ");
		await submit(input.form as HTMLFormElement);
		// An empty nickname removes the nickname. The core then shows the hostname.
		expect(native.workspaceRename).toHaveBeenCalledWith(WORK.id, null);
		expect(container.textContent).toContain("work.example.com");

		await click(button(container, "Remove lab.example.org"));
		expect(container.querySelector("[role=alertdialog]")?.textContent).toContain("Remove lab.example.org?");
		expect(native.workspaceRemove).not.toHaveBeenCalled();
		await click(button(container, /^Remove$/));
		expect(native.workspaceRemove).toHaveBeenCalledWith(LAB.id);
		expect(container.textContent).not.toContain("lab.example.org");
		expect(await violations(container)).toEqual([]);
	});

	it("tells the person how to start when the list is empty", async () => {
		const { native } = fakeNative();
		const container = await mount(native);
		expect(container.textContent).toContain("No workspaces yet.");
		expect(container.querySelector('a[href="#/add"]')).not.toBeNull();
	});
});

describe("the Cannot reach screen", () => {
	// The core sends `cannot-reach` when a workspace did not load and has no saved app. Without this screen, the
	// person sees the error page of the webview and has no way back.
	it("names the workspace, opens it again with Try again, and goes back to the list", async () => {
		const fake = fakeNative({ workspaces: [WORK, LAB] });
		const container = await mount(fake.native);
		await fake.emitCannotReach(WORK.id);
		expect(container.querySelector("h2")?.textContent).toBe("Cannot reach Work");
		expect(container.textContent).toContain("work.example.com");
		await click(button(container, "Try again"));
		expect(fake.native.workspaceOpen).toHaveBeenCalledWith(WORK.id);
		expect(await violations(container)).toEqual([]);
		expect(container.querySelector('.shell-main a[href="#/"]')?.textContent).toBe("Back to the workspaces");
	});
});

describe("the add flow", () => {
	// The core checks the host. The shell shows its sentence and never adds a host that failed the check.
	it("shows the refusal of the core and adds nothing", async () => {
		const { native } = fakeNative({ check: "This host is not an Asterra workspace." });
		const container = await mount(native, "#/add");
		await type(container.querySelector("input") as HTMLInputElement, "example.com");
		await submit(container.querySelector("form") as HTMLFormElement);
		expect(native.workspaceCheck).toHaveBeenCalledWith("example.com");
		expect(container.querySelector("[role=alert]")?.textContent).toBe("This host is not an Asterra workspace.");
		expect(native.workspaceAdd).not.toHaveBeenCalled();
		expect(await violations(container)).toEqual([]);
	});

	// A host that sends the app to a different hostname could be a trap. The person must name the new host.
	it("needs a confirmation of a moved host, then adds the final host and opens it", async () => {
		const { native } = fakeNative({
			check: { typed_host: "example.com", final_host: "work.example.com", needs_confirm: true, token: "t9" },
		});
		const container = await mount(native, "#/add");
		await type(container.querySelector("input") as HTMLInputElement, "example.com");
		await submit(container.querySelector("form") as HTMLFormElement);
		expect(container.textContent).toContain("that host sends the app to work.example.com");
		const add = button(container, "Add workspace");
		expect(add.disabled).toBe(true);
		await click(container.querySelector<HTMLInputElement>("input[type=checkbox]") as HTMLInputElement);
		expect(add.disabled).toBe(false);
		expect(await violations(container)).toEqual([]);
		await submit(add.form as HTMLFormElement);
		expect(native.workspaceAdd).toHaveBeenCalledWith("t9", "work.example.com", null);
		expect(native.workspaceOpen).toHaveBeenCalledWith("0123456789abcdef");
		expect(window.location.hash).toBe("#/");
	});

	it("adds a host that did not move without a confirmation", async () => {
		const { native } = fakeNative();
		const container = await mount(native, "#/add");
		await type(container.querySelector("input") as HTMLInputElement, "a.example");
		await submit(container.querySelector("form") as HTMLFormElement);
		expect(container.querySelector("input[type=checkbox]")).toBeNull();
		await submit(button(container, "Add workspace").form as HTMLFormElement);
		expect(native.workspaceAdd).toHaveBeenCalledWith("t1", null, null);
	});
});

describe("the lock", () => {
	// While the app is locked, the shell must not show the list. Only the lock screen renders.
	it("shows only the lock screen while locked, and the list after an unlock", async () => {
		const { native, emitLock } = fakeNative({ workspaces: [WORK], lock: { state: "locked", supported: true } });
		const container = await mount(native);
		expect(container.textContent).toContain("Asterra is locked");
		expect(container.textContent).not.toContain("Work");
		expect(native.workspacesList).not.toHaveBeenCalled();
		expect(await violations(container)).toEqual([]);

		await click(button(container, "Unlock"));
		expect(container.textContent).toContain("Work");

		await emitLock({ state: "locked", supported: true });
		expect(container.textContent).not.toContain("Work");
	});

	it("stays locked when the authentication fails, and shows why", async () => {
		const { native } = fakeNative({
			lock: { state: "locked", supported: true },
			unlock: "The authentication was cancelled.",
		});
		const container = await mount(native);
		await click(button(container, "Unlock"));
		expect(container.querySelector("[role=alert]")?.textContent).toBe("The authentication was cancelled.");
		expect(container.textContent).toContain("Asterra is locked");
	});

	// When the core gives no lock state, the shell does not assume that the app is unlocked.
	it("shows the lock screen when the core gives no lock state", async () => {
		const { native } = fakeNative({ workspaces: [WORK] });
		native.lockStatus.mockRejectedValueOnce("No state.");
		const container = await mount(native);
		expect(container.textContent).toContain("Asterra is locked");
	});

	// The answer of the first lock_status can be older than a lock event. The older state must not show the list.
	it("keeps the lock screen of an event when the first lock state arrives later", async () => {
		const { native, emitLock } = fakeNative({ workspaces: [WORK] });
		let answer: (status: LockStatus) => void = () => {};
		native.lockStatus.mockReturnValueOnce(new Promise<LockStatus>((resolve) => (answer = resolve)));
		const container = await mount(native);
		await emitLock({ state: "locked", supported: true });
		answer({ state: "unlocked", supported: true });
		await settle();
		expect(container.textContent).toContain("Asterra is locked");
		expect(container.textContent).not.toContain("Work");
	});
});

describe("the settings", () => {
	it("turns on the lock through the core, and offers Lock now after the change", async () => {
		const { native } = fakeNative();
		const container = await mount(native, "#/settings");
		const checkbox = container.querySelector<HTMLInputElement>("input[type=checkbox]") as HTMLInputElement;
		expect(button(container, "Save settings").disabled).toBe(true);
		await click(checkbox);
		await submit(container.querySelector("form") as HTMLFormElement);
		expect(native.settingsSet).toHaveBeenCalledWith({
			lock_enabled: true,
			lock_after_secs: 300,
			close_to_tray: true,
			start_at_login: false,
			update_check: true,
			update_channel: "stable",
		});
		expect(container.querySelector("[role=status]")?.textContent).toBe("The settings are saved.");
		await settle();
		await click(button(container, "Lock now"));
		expect(container.textContent).toContain("Asterra is locked");
	});

	it("cannot turn on the lock on a device without a lock, and says why", async () => {
		const { native } = fakeNative({ lock: { state: "disabled", supported: false } });
		const container = await mount(native, "#/settings");
		expect(container.querySelector<HTMLInputElement>("input[type=checkbox]")?.disabled).toBe(true);
		expect(container.textContent).toContain("so the app cannot lock");
		expect(await violations(container)).toEqual([]);
	});

	// A lock that is on stays on when the biometric goes away. The person must be able to turn it off.
	it("can turn off a lock that is on when the device has no biometric now", async () => {
		const { native } = fakeNative({
			lock: { state: "unlocked", supported: false },
			settings: {
				lock_enabled: true,
				lock_after_secs: 300,
				close_to_tray: true,
				start_at_login: false,
				update_check: true,
				update_channel: "stable",
			},
		});
		const container = await mount(native, "#/settings");
		const checkbox = container.querySelector<HTMLInputElement>("input[type=checkbox]") as HTMLInputElement;
		expect(checkbox.disabled).toBe(false);
		await click(checkbox);
		await submit(container.querySelector("form") as HTMLFormElement);
		expect(native.settingsSet).toHaveBeenCalledWith(expect.objectContaining({ lock_enabled: false }));
	});
});

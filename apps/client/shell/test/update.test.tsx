import { afterEach, describe, expect, it, vi } from "vitest";
import type { UpdatePhase, UpdateStatus } from "../src/native.ts";
import { button, click, fakeNative, render, settle, submit, violations } from "./harness.tsx";

// The update notice and the update settings of the shell, with a fake of the core commands. The core decides
// which offer is valid, when to check and when to refuse an install (crates/core/tests/update.rs).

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

const NOTES = "https://github.com/jaredwray/asterra/releases/tag/client-v0.2.0";
const AVAILABLE: UpdatePhase = { kind: "available", version: "0.2.0", notes: NOTES };

function status(phase: UpdatePhase, extra: Partial<UpdateStatus> = {}): UpdateStatus {
	return {
		available_in_build: true,
		check: true,
		channel: "stable",
		phase,
		notice: phase.kind === "available" || phase.kind === "downloading",
		last_check_ms: null,
		...extra,
	};
}

describe("the update notice", () => {
	it("shows the new version with Install and restart, Later and the release notes", async () => {
		const { native } = fakeNative({ update: status(AVAILABLE) });
		const container = await mount(native);
		const notice = container.querySelector(".update");
		expect(notice?.querySelector("h2")?.textContent).toBe("Asterra 0.2.0 is available");
		expect(notice?.querySelector<HTMLAnchorElement>("a")?.getAttribute("href")).toBe(NOTES);
		await click(button(container, "Install and restart"));
		expect(native.updateInstall).toHaveBeenCalledTimes(1);
		expect(await violations(container)).toEqual([]);
	});

	it("hides the notice after Later", async () => {
		const { native } = fakeNative({ update: status(AVAILABLE) });
		const container = await mount(native);
		await click(button(container, "Later"));
		expect(native.updateLater).toHaveBeenCalledTimes(1);
		expect(container.querySelector(".update")).toBeNull();
	});

	it("shows the progress of the download in a status region, and no second install", async () => {
		const phase: UpdatePhase = {
			kind: "downloading",
			version: "0.2.0",
			notes: NOTES,
			done: 5_000_000,
			total: 20_000_000,
		};
		const { native } = fakeNative({ update: status(phase) });
		const container = await mount(native);
		expect(container.querySelector(".update [role=status]")?.textContent).toBe(
			"The app downloads the update: 5.0 MB of 20.0 MB. Then it restarts.",
		);
		expect(button(container, "Install and restart").disabled).toBe(true);
	});

	it("shows the refusal of the core", async () => {
		const { native } = fakeNative({ update: status(AVAILABLE), install: "Unlock the app first." });
		const container = await mount(native);
		await click(button(container, "Install and restart"));
		expect(container.querySelector(".update [role=alert]")?.textContent).toBe("Unlock the app first.");
	});

	it("shows no notice over the lock screen, and reads the state again after the unlock", async () => {
		const { native, emitLock } = fakeNative({ update: status(AVAILABLE), lock: { state: "locked", supported: true } });
		const container = await mount(native);
		expect(container.querySelector(".update")).toBeNull();
		expect(native.updateStatus).not.toHaveBeenCalled();
		await emitLock({ state: "unlocked", supported: true });
		await settle();
		expect(container.querySelector(".update")).not.toBeNull();
	});

	it("reads the state again when the core sends update-changed", async () => {
		const fake = fakeNative({ update: status({ kind: "idle" }) });
		const container = await mount(fake.native);
		expect(container.querySelector(".update")).toBeNull();
		await fake.emitUpdate(status(AVAILABLE));
		expect(container.querySelector(".update")).not.toBeNull();
	});
});

describe("the update settings", () => {
	it("saves the checks and the channel, and checks now", async () => {
		const { native } = fakeNative({ update: status({ kind: "idle" }) });
		native.updateCheck.mockResolvedValueOnce(status({ kind: "current" }));
		const container = await mount(native, "#/settings");
		const box = [...container.querySelectorAll<HTMLLabelElement>("label")].find((label) =>
			label.textContent?.includes("Check for updates"),
		);
		await click(box?.querySelector("input") as HTMLInputElement);
		const channel = container.querySelector<HTMLSelectElement>("select[aria-describedby=channel-hint]");
		if (!channel) throw new Error("No channel field");
		await vi.waitFor(() => expect(channel.value).toBe("stable"));
		channel.value = "preview";
		channel.dispatchEvent(new Event("change", { bubbles: true }));
		await settle();
		await submit(container.querySelector("form") as HTMLFormElement);
		expect(native.settingsSet).toHaveBeenCalledWith(
			expect.objectContaining({ update_check: false, update_channel: "preview" }),
		);
		await click(button(container, "Check now"));
		expect(native.updateCheck).toHaveBeenCalledTimes(1);
		expect(container.textContent).toContain("Asterra is up to date.");
		expect(await violations(container)).toEqual([]);
	});

	it("says that a build with no update key has no updates", async () => {
		const { native } = fakeNative({ update: status({ kind: "idle" }, { available_in_build: false }) });
		const container = await mount(native, "#/settings");
		expect(container.textContent).toContain("Updates are not available in this build.");
		expect(container.textContent).not.toContain("Check now");
	});
});

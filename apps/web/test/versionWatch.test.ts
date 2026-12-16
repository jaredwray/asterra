import { describe, expect, it, vi } from "vitest";
import { hasOpenWork, reportOpenWork, reportOpenWorkCheck } from "../src/lib/openWork.ts";
import { startVersionWatch, versionAction } from "../src/lib/versionWatch.ts";

// The version rules of offline mode (`apps/client/README.md` › New versions of the web app). A hidden window with
// no open work loads the new build by itself. A visible window, and a window with open work, show the notice.

describe("the version rules", () => {
	it.each([
		[{ newVersion: false, visible: false, openWork: false }, "none"],
		[{ newVersion: true, visible: false, openWork: false }, "reload"],
		[{ newVersion: true, visible: true, openWork: false }, "notice"],
		[{ newVersion: true, visible: false, openWork: true }, "notice"],
		[{ newVersion: true, visible: true, openWork: true }, "notice"],
	] as const)("%j gives %s", (state, action) => {
		expect(versionAction(state)).toBe(action);
	});

	it("a window with open work does not load again, and loads when the work ends and the window hides", async () => {
		const target = new EventTarget();
		const visibility = new EventTarget();
		const state = { visible: true };
		const reload = vi.fn();
		const onNotice = vi.fn();
		const keepNewVersion = vi.fn(async () => true);
		let hello = () => {};
		const done = reportOpenWork("composer");
		const stop = startVersionWatch({
			check: async () => true,
			visible: () => state.visible,
			openWork: hasOpenWork,
			reload,
			onNotice,
			keepNewVersion,
			onHello: (listener) => {
				hello = listener;
				return () => {};
			},
			target,
			visibility,
		});
		await vi.waitFor(() => expect(onNotice).toHaveBeenCalled());
		expect(keepNewVersion).toHaveBeenCalledTimes(1);

		// Hidden, but the composer has text: no reload.
		state.visible = false;
		visibility.dispatchEvent(new Event("visibilitychange"));
		hello();
		await Promise.resolve();
		expect(reload).not.toHaveBeenCalled();

		// A store with a change that is not saved is open work too.
		done();
		let unsaved = true;
		const stopCheck = reportOpenWorkCheck(() => unsaved);
		visibility.dispatchEvent(new Event("visibilitychange"));
		expect(reload).not.toHaveBeenCalled();
		unsaved = false;
		visibility.dispatchEvent(new Event("visibilitychange"));
		expect(reload).toHaveBeenCalledTimes(1);
		expect(keepNewVersion).toHaveBeenCalledTimes(1);
		stopCheck();
		stop();
	});

	it("a hidden window loads again only after the device has the new build, and then one time", async () => {
		const state = { kept: false };
		const reload = vi.fn();
		const keepNewVersion = vi.fn(async () => state.kept);
		let hello = () => {};
		const stop = startVersionWatch({
			check: async () => true,
			visible: () => false,
			openWork: () => false,
			reload,
			onNotice: vi.fn(),
			keepNewVersion,
			onHello: (listener) => {
				hello = listener;
				return () => {};
			},
			target: new EventTarget(),
			visibility: new EventTarget(),
		});
		// A slow network: the service worker does not have the new build. A load now can give the old saved page.
		await vi.waitFor(() => expect(keepNewVersion).toHaveBeenCalledTimes(1));
		hello();
		await vi.waitFor(() => expect(keepNewVersion).toHaveBeenCalledTimes(2));
		expect(reload).not.toHaveBeenCalled();
		// The next check asks again. The device now has the new build.
		state.kept = true;
		hello();
		await vi.waitFor(() => expect(reload).toHaveBeenCalled());
		stop();
	});
});

import type { MailSettings } from "@asterra/contracts";
import { createLatestSave } from "../../lib/latestSave.ts";

// The mail settings of the person in the web app, and the Labels choice of the sidebar of Mail. The shell
// keeps one of these (`useMailSettings` in `data.ts`). It has no DOM, so apps/web/test checks it.
//
// Each answer of the server has all the settings. An answer to a request that started before a Labels click
// can come after the click. Such an answer must not change the Labels section on the screen. So:
// - A load changes the Labels section only when no Labels click and no Labels save came after its start.
// - The answer of a different save (the default From address) keeps the Labels section on the screen.
// - The answer of a Labels save changes only the Labels section.

export interface MailSettingsServer {
	/** `mail.get_settings`. */
	get: () => Promise<MailSettings>;
	/** `mail.update_settings` with `sidebar.labels_expanded`. */
	saveLabels: (open: boolean) => Promise<MailSettings>;
}

export interface MailSettingsSync {
	/** Gets the settings from the server. A load that fails changes nothing. */
	load(): void;
	/** Keeps the settings that a different save returned. The Labels section stays as it is on the screen. */
	saved(next: MailSettings): void;
	/** Opens or closes the Labels section at once, and saves the choice. One save runs at a time. */
	setLabelsOpen(open: boolean): void;
	/**
	 * Ends the sync when the session ends: a Labels choice that waits is dropped, and no answer changes the
	 * settings after it. So a request never goes out with the session of the next person.
	 */
	stop(): void;
}

/**
 * `onChange` gets each new state of the settings. `onLabelsFailed` runs when a Labels save fails. The sync
 * then loads the settings again, so the screen shows the stored value.
 */
export function createMailSettingsSync(
	server: MailSettingsServer,
	onChange: (settings: MailSettings) => void,
	onLabelsFailed: () => void,
): MailSettingsSync {
	let current: MailSettings | null = null;
	// It grows at each Labels click and at the end of each Labels save.
	let labelsEpoch = 0;
	let labelsSaving = false;
	let stopped = false;

	const set = (next: MailSettings) => {
		if (stopped) return;
		current = next;
		onChange(next);
	};
	/** `next` with the Labels section that the screen shows. */
	const withScreenLabels = (next: MailSettings): MailSettings =>
		current ? { ...next, sidebar: { ...next.sidebar, labels_expanded: current.sidebar.labels_expanded } } : next;

	const saveLabels = createLatestSave(server.saveLabels, {
		done: (next) => {
			labelsEpoch += 1;
			labelsSaving = false;
			// Only the Labels section: the other settings of this answer can be older than the screen.
			set(
				current ? { ...current, sidebar: { ...current.sidebar, labels_expanded: next.sidebar.labels_expanded } } : next,
			);
		},
		failed: () => {
			labelsEpoch += 1;
			labelsSaving = false;
			onLabelsFailed();
			load();
		},
	});

	function load(): void {
		if (stopped) return;
		const epoch = labelsEpoch;
		const quiet = !labelsSaving;
		server.get().then(
			(next) => set(quiet && epoch === labelsEpoch ? next : withScreenLabels(next)),
			() => {
				// The settings stay as they are. A 401 shows the sign-in page through lib/api.ts.
			},
		);
	}

	return {
		load,
		saved: (next) => set(withScreenLabels(next)),
		setLabelsOpen(open) {
			if (stopped) return;
			labelsEpoch += 1;
			labelsSaving = true;
			if (current) set({ ...current, sidebar: { ...current.sidebar, labels_expanded: open } });
			saveLabels.save(open);
		},
		stop() {
			stopped = true;
			saveLabels.stop();
		},
	};
}

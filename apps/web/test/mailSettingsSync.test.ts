import type { MailSettings } from "@asterra/contracts";
import { describe, expect, it, vi } from "vitest";
import { createMailSettingsSync } from "../src/features/mail/mailSettingsSync.ts";

/** Settings with the Labels section open or closed, and one default From address. */
function settings(labels: boolean, from = "prn_b"): MailSettings {
	return {
		sidebar: { shared_mailboxes_collapsed: false, agent_mailboxes_collapsed: false, labels_expanded: labels },
		default_from: { prn_a: from },
	};
}

/** A promise that the test settles. */
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

/** A server whose answers the test gives, and the settings that the screen shows. */
function setup() {
	const gets: ReturnType<typeof deferred<MailSettings>>[] = [];
	const saves: { open: boolean; answer: ReturnType<typeof deferred<MailSettings>> }[] = [];
	const failed = vi.fn();
	let screen: MailSettings | null = null;
	const sync = createMailSettingsSync(
		{
			get: () => {
				const answer = deferred<MailSettings>();
				gets.push(answer);
				return answer.promise;
			},
			saveLabels: (open) => {
				const answer = deferred<MailSettings>();
				saves.push({ open, answer });
				return answer.promise;
			},
		},
		(next) => {
			screen = next;
		},
		failed,
	);
	return { sync, gets, saves, failed, screen: () => screen };
}

/** Lets the promise callbacks run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("mail settings sync", () => {
	it("keeps a Labels click when a load that started before it answers after its save", async () => {
		const { sync, gets, saves, screen } = setup();
		sync.load();
		gets[0]?.resolve(settings(false));
		await settle();

		// The window gets the focus with the click: the load starts first, and its answer comes last.
		sync.load();
		sync.setLabelsOpen(true);
		expect(screen()?.sidebar.labels_expanded).toBe(true);
		saves[0]?.answer.resolve(settings(true));
		await settle();
		gets[1]?.resolve(settings(false, "prn_c"));
		await settle();
		expect(screen()).toEqual(settings(true, "prn_c"));

		// A load that starts after the save shows the server, also a change from a different browser.
		sync.load();
		gets[2]?.resolve(settings(false, "prn_c"));
		await settle();
		expect(screen()).toEqual(settings(false, "prn_c"));
	});

	it("keeps the Labels section on the screen when a different save answers", async () => {
		const { sync, gets, saves, screen } = setup();
		sync.load();
		gets[0]?.resolve(settings(false));
		await settle();

		sync.setLabelsOpen(true);
		// The default From save started before the click, so its answer has the old Labels value.
		sync.saved(settings(false, "prn_c"));
		expect(screen()).toEqual(settings(true, "prn_c"));
		// The answer of the Labels save changes only the Labels section.
		saves[0]?.answer.resolve(settings(true, "prn_b"));
		await settle();
		expect(screen()).toEqual(settings(true, "prn_c"));
	});

	it("tells about a failed Labels save, and shows the stored value again", async () => {
		const { sync, gets, saves, failed, screen } = setup();
		sync.load();
		gets[0]?.resolve(settings(false));
		await settle();

		sync.setLabelsOpen(true);
		saves[0]?.answer.reject(new Error("offline"));
		await settle();
		expect(failed).toHaveBeenCalledTimes(1);
		expect(gets).toHaveLength(2);
		gets[1]?.resolve(settings(false));
		await settle();
		expect(screen()?.sidebar.labels_expanded).toBe(false);
	});

	it("sends no waiting Labels choice and applies no answer after the session ends", async () => {
		const { sync, gets, saves, failed, screen } = setup();
		sync.load();
		gets[0]?.resolve(settings(false));
		await settle();

		sync.setLabelsOpen(true);
		sync.setLabelsOpen(false);
		// The person signs out while the first save runs. The next person must not get the waiting choice.
		sync.stop();
		saves[0]?.answer.resolve(settings(true));
		await settle();
		expect(saves).toHaveLength(1);
		expect(screen()?.sidebar.labels_expanded).toBe(false);

		sync.load();
		sync.setLabelsOpen(true);
		expect(gets).toHaveLength(1);
		expect(saves).toHaveLength(1);
		expect(failed).not.toHaveBeenCalled();
	});
});

// The microphone and the camera that each person chose for Meet. The browser keeps the choice in localStorage for
// each person: the principal id of a member, or `guest` for each guest of this browser. A device id names a device
// of one browser for this site only. So the choice stays in the browser, and the server never gets it. A browser can
// give a device a new id, for example when it did not keep the permission. So the choice also has the name of the
// device, and the page finds the device by its name when the id is unknown. It has no DOM, so apps/web/test checks
// it.

/** The part of `localStorage` that the choice uses. */
export type DeviceStorage = Pick<Storage, "getItem" | "setItem">;

/** A device that the person selected: its id and its name when the person selected it. */
export interface SavedDevice {
	id: string;
	label: string;
}

/** The microphone and the camera of a person. Null: the default device of the browser. */
export interface DeviceChoice {
	audio: SavedDevice | null;
	video: SavedDevice | null;
}

/** The fields of a `MediaDeviceInfo` that the page uses. */
export type DeviceInfo = Pick<MediaDeviceInfo, "deviceId" | "kind" | "label">;

/** A device in a list of the page. */
export interface DeviceOption {
	id: string;
	label: string;
}

/** The start of the `localStorage` key. The id of the person, or `guest`, follows. */
const PREFIX = "asterra.meet.devices.";

export const NO_CHOICE: DeviceChoice = { audio: null, video: null };

/** The key of the choice of one person. `personId` is null for a guest. */
export function deviceChoiceKey(personId: string | null): string {
	return `${PREFIX}${personId ?? "guest"}`;
}

function savedDevice(value: unknown): SavedDevice | null {
	if (typeof value !== "object" || value === null) return null;
	const { id, label } = value as { id?: unknown; label?: unknown };
	if (typeof id !== "string" || id === "" || id.length > 512) return null;
	return { id, label: typeof label === "string" ? label.slice(0, 512) : "" };
}

/** The saved choice. A value that is missing or not from this app gives the default devices. */
export function readDeviceChoice(storage: DeviceStorage | null, key: string): DeviceChoice {
	if (!storage) return NO_CHOICE;
	try {
		const parsed: unknown = JSON.parse(storage.getItem(key) ?? "null");
		if (typeof parsed !== "object" || parsed === null) return NO_CHOICE;
		const { audio, video } = parsed as { audio?: unknown; video?: unknown };
		return { audio: savedDevice(audio), video: savedDevice(video) };
	} catch {
		return NO_CHOICE;
	}
}

/** Saves the choice. When the browser refuses the write, the choice stays only until the page closes. */
export function writeDeviceChoice(storage: DeviceStorage | null, key: string, choice: DeviceChoice): void {
	try {
		storage?.setItem(key, JSON.stringify({ audio: choice.audio, video: choice.video }));
	} catch {
		// The browser refused the write.
	}
}

/** `localStorage`, or null when the browser refuses it. */
export function deviceStorage(): DeviceStorage | null {
	try {
		return window.localStorage;
	} catch {
		return null;
	}
}

/**
 * The devices of one kind for a list. Before the person allows a device, the browser gives no id and no name: such
 * an entry cannot be opened, so the list leaves it out. A device with no name gets a number.
 */
export function deviceOptions(devices: readonly DeviceInfo[], kind: "audioinput" | "videoinput"): DeviceOption[] {
	const options: DeviceOption[] = [];
	const seen = new Set<string>();
	for (const device of devices) {
		if (device.kind !== kind || device.deviceId === "" || seen.has(device.deviceId)) continue;
		seen.add(device.deviceId);
		const fallback = `${kind === "audioinput" ? "Microphone" : "Camera"} ${options.length + 1}`;
		options.push({ id: device.deviceId, label: device.label.trim() || fallback });
	}
	return options;
}

/**
 * The id that the saved device has now: the device with the saved id, else the one device with the saved name. Null
 * when no device of the list matches, for example before the person allows a device: the browser then gives no ids
 * and no names.
 */
export function findDevice(
	devices: readonly DeviceInfo[],
	kind: "audioinput" | "videoinput",
	saved: SavedDevice | null,
): string | null {
	if (!saved) return null;
	const usable = devices.filter((device) => device.kind === kind && device.deviceId !== "");
	if (usable.some((device) => device.deviceId === saved.id)) return saved.id;
	if (saved.label === "") return null;
	const named = usable.filter((device) => device.label === saved.label);
	// Two devices with the same name: the page cannot know which one the person selected.
	return named.length === 1 ? (named[0]?.deviceId ?? null) : null;
}

/**
 * The device that a list shows as selected: the device of the open track, else the saved device, else the first
 * device. Null when the list is empty. A device that is not in the list now does not count.
 */
export function selectedDevice(
	options: readonly DeviceOption[],
	open: string | null | undefined,
	saved: string | null,
): string | null {
	for (const id of [open, saved]) {
		if (id && options.some((option) => option.id === id)) return id;
	}
	return options[0]?.id ?? null;
}

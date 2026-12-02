import { describe, expect, it } from "vitest";
import {
	type DeviceStorage,
	deviceChoiceKey,
	deviceOptions,
	findDevice,
	NO_CHOICE,
	readDeviceChoice,
	selectedDevice,
	writeDeviceChoice,
} from "../src/features/meet/devicePrefs.ts";

function memoryStorage(): DeviceStorage & { items: Map<string, string> } {
	const items = new Map<string, string>();
	return {
		items,
		getItem: (key) => items.get(key) ?? null,
		setItem: (key, value) => void items.set(key, value),
	};
}

// Each person of one browser has a microphone and a camera of their own for Meet.
describe("the device choice of a person", () => {
	it("keeps a choice for each person, and one for the guests of the browser", () => {
		const storage = memoryStorage();
		const ada = { audio: { id: "mic-2", label: "Headset" }, video: { id: "cam-1", label: "Desk camera" } };
		const guest = { audio: null, video: { id: "cam-2", label: "" } };
		writeDeviceChoice(storage, deviceChoiceKey("prn_ada"), ada);
		writeDeviceChoice(storage, deviceChoiceKey(null), guest);
		expect(readDeviceChoice(storage, deviceChoiceKey("prn_ada"))).toEqual(ada);
		expect(readDeviceChoice(storage, deviceChoiceKey(null))).toEqual(guest);
		expect(readDeviceChoice(storage, deviceChoiceKey("prn_lin"))).toEqual(NO_CHOICE);
	});

	it("gives the default devices for a value that is not from this app, and with no storage", () => {
		const storage = memoryStorage();
		const key = deviceChoiceKey("prn_ada");
		const odd = [
			JSON.stringify({ audio: 7, video: "cam-1" }),
			JSON.stringify({ audio: { id: "" }, video: { label: "Desk camera" } }),
		];
		for (const value of ["not json", "null", "42", ...odd]) {
			storage.items.set(key, value);
			expect(readDeviceChoice(storage, key), value).toEqual(NO_CHOICE);
		}
		expect(readDeviceChoice(null, key)).toEqual(NO_CHOICE);
	});

	it("survives a browser that refuses the write", () => {
		const refusing: DeviceStorage = {
			getItem: () => null,
			setItem: () => {
				throw new DOMException("full", "QuotaExceededError");
			},
		};
		expect(() => writeDeviceChoice(refusing, deviceChoiceKey(null), NO_CHOICE)).not.toThrow();
	});
});

describe("the lists of devices", () => {
	const devices = [
		{ kind: "audioinput", deviceId: "default", label: "Default - Desk microphone" },
		{ kind: "audioinput", deviceId: "mic-1", label: "Desk microphone" },
		{ kind: "audioinput", deviceId: "mic-2", label: "" },
		{ kind: "videoinput", deviceId: "cam-1", label: "Built-in camera" },
		{ kind: "audiooutput", deviceId: "out-1", label: "Speakers" },
	] as const;

	it("lists each device of a kind once, and numbers a device with no name", () => {
		expect(deviceOptions([...devices, devices[1]], "audioinput")).toEqual([
			{ id: "default", label: "Default - Desk microphone" },
			{ id: "mic-1", label: "Desk microphone" },
			{ id: "mic-2", label: "Microphone 3" },
		]);
		expect(deviceOptions(devices, "videoinput")).toEqual([{ id: "cam-1", label: "Built-in camera" }]);
	});

	it("leaves out the entries that the browser gives before the person allows a device", () => {
		expect(deviceOptions([{ kind: "videoinput", deviceId: "", label: "" }], "videoinput")).toEqual([]);
	});

	it("finds a saved device by its id, else by its one name, and not before the person allows a device", () => {
		const saved = { id: "old-id", label: "Desk microphone" };
		expect(findDevice(devices, "audioinput", { id: "mic-2", label: "Headset" })).toBe("mic-2");
		// The browser gave the device a new id.
		expect(findDevice(devices, "audioinput", saved)).toBe("mic-1");
		// The name of a camera does not find a microphone.
		expect(findDevice(devices, "videoinput", saved)).toBeNull();
		expect(findDevice(devices, "audioinput", { id: "old-id", label: "" })).toBeNull();
		expect(findDevice(devices, "audioinput", null)).toBeNull();
		// Two devices with the saved name: the page cannot know which one.
		const twins = [...devices, { kind: "audioinput", deviceId: "mic-3", label: "Desk microphone" }] as const;
		expect(findDevice(twins, "audioinput", saved)).toBeNull();
		// Before the prompt, the browser gives entries with no id and no name.
		expect(findDevice([{ kind: "audioinput", deviceId: "", label: "" }], "audioinput", saved)).toBeNull();
	});

	it("selects the open device, else the saved one, else the first, and ignores a device that is not connected", () => {
		const options = deviceOptions(devices, "audioinput");
		expect(selectedDevice(options, "mic-1", "mic-2")).toBe("mic-1");
		expect(selectedDevice(options, undefined, "mic-2")).toBe("mic-2");
		expect(selectedDevice(options, "gone", "gone-too")).toBe("default");
		expect(selectedDevice([], "mic-1", "mic-1")).toBeNull();
	});
});

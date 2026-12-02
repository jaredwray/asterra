import { useEffect, useId, useState } from "react";
import { Select } from "../../lib/Select.tsx";
import {
	type DeviceChoice,
	type DeviceOption,
	deviceOptions,
	findDevice,
	type SavedDevice,
	selectedDevice,
} from "./devicePrefs.ts";
import { listDevices } from "./devices.ts";

// The lists of the microphones and the cameras of this browser: on the device check before the join, and in the
// settings of the call. The parent opens the device and saves the choice.

/**
 * The microphones and the cameras of the browser. The lists change when a device connects or disconnects, and when
 * `revision` changes: the browser gives the names only after the person allows a device.
 */
export function useDeviceOptions(revision: unknown): {
	devices: MediaDeviceInfo[];
	audio: DeviceOption[];
	video: DeviceOption[];
} {
	const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `revision` only asks for a new list.
	useEffect(() => {
		let live = true;
		const refresh = () =>
			void listDevices().then((next) => {
				if (live) setDevices(next);
			});
		refresh();
		const media = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
		media?.addEventListener?.("devicechange", refresh);
		return () => {
			live = false;
			media?.removeEventListener?.("devicechange", refresh);
		};
	}, [revision]);
	return { devices, audio: deviceOptions(devices, "audioinput"), video: deviceOptions(devices, "videoinput") };
}

interface DeviceSettingsProps {
	/** The track of the microphone and of the camera that the page has now, or null. */
	audio: MediaStreamTrack | null;
	video: MediaStreamTrack | null;
	/** The saved choice of the person. */
	choice: DeviceChoice;
	/** The person selected a device. `label` is the name that the browser gives, and can be empty. */
	onAudio(device: SavedDevice): void;
	onVideo(device: SavedDevice): void;
	disabled?: boolean;
	/** The first list gets the focus when a `Dialog` opens. */
	autoFocus?: boolean;
}

export function DeviceSettings({ audio, video, choice, onAudio, onVideo, disabled, autoFocus }: DeviceSettingsProps) {
	const options = useDeviceOptions(`${audio?.id ?? ""}/${video?.id ?? ""}`);
	const pick = (id: string): SavedDevice => ({
		id,
		label: options.devices.find((device) => device.deviceId === id)?.label ?? "",
	});
	return (
		<div className="meet-devices">
			<DeviceField
				label="Microphone"
				empty="No microphone"
				options={options.audio}
				value={selectedDevice(
					options.audio,
					audio?.getSettings().deviceId,
					findDevice(options.devices, "audioinput", choice.audio),
				)}
				onChange={(id) => onAudio(pick(id))}
				disabled={disabled}
				autoFocus={autoFocus}
			/>
			<DeviceField
				label="Camera"
				empty="No camera"
				options={options.video}
				value={selectedDevice(
					options.video,
					video?.getSettings().deviceId,
					findDevice(options.devices, "videoinput", choice.video),
				)}
				onChange={(id) => onVideo(pick(id))}
				disabled={disabled}
			/>
		</div>
	);
}

interface DeviceFieldProps {
	label: string;
	empty: string;
	options: DeviceOption[];
	value: string | null;
	onChange(deviceId: string): void;
	disabled?: boolean | undefined;
	autoFocus?: boolean | undefined;
}

function DeviceField({ label, empty, options, value, onChange, disabled, autoFocus }: DeviceFieldProps) {
	const id = useId();
	return (
		<div className="field">
			<label htmlFor={id} className="field-label">
				{label}
			</label>
			<Select
				id={id}
				value={value ?? ""}
				options={options.map((option) => ({ value: option.id, label: option.label }))}
				placeholder={empty}
				onChange={onChange}
				disabled={Boolean(disabled) || options.length === 0}
				{...(autoFocus ? { "data-autofocus": true } : {})}
			/>
		</div>
	);
}

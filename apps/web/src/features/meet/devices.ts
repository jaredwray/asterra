import { type DeviceChoice, findDevice, NO_CHOICE, type SavedDevice } from "./devicePrefs.ts";

// The microphone and the camera of the browser. A person can refuse one or both, and a phone can have no camera.
// The join flow then continues with what the browser gives: audio and video, audio only, video only, or nothing,
// to listen and watch. A person can choose the microphone and the camera (`DeviceChoice`).

export interface LocalMedia {
	stream: MediaStream;
	audio: MediaStreamTrack | null;
	video: MediaStreamTrack | null;
	/** A text for the person when the browser did not give a device, or null. */
	problem: string | null;
}

const VIDEO: MediaTrackConstraints = { width: { ideal: 640 }, height: { ideal: 360 }, facingMode: "user" };
const AUDIO: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

/**
 * The constraints of a kind. A device id is `exact`: an `ideal` id can lose to the ideal size, and the browser then
 * gives a different camera. Null: the default device of the browser.
 */
function constraints(kind: "audio" | "video", id: string | null): MediaTrackConstraints {
	if (id === null) return kind === "audio" ? AUDIO : VIDEO;
	if (kind === "audio") return { ...AUDIO, deviceId: { exact: id } };
	// A selected camera has a direction already.
	const { facingMode: _facingMode, ...video } = VIDEO;
	return { ...video, deviceId: { exact: id } };
}

/** The name of a media error. Some browsers give an `OverconstrainedError` that is not a `DOMException`. */
function deviceName(error: unknown): string {
	const name = (error as { name?: unknown } | null)?.name;
	return typeof name === "string" ? name : "";
}

/** True when the error says that the device is not connected now. */
function deviceGone(error: unknown): boolean {
	return ["OverconstrainedError", "NotFoundError"].includes(deviceName(error));
}

/**
 * Asks for one kind with the saved device. When that device is not connected now, it asks for the default device, so
 * a saved choice never stops a call.
 */
async function requestKind(devices: MediaDevices, kind: "audio" | "video", id: string | null): Promise<MediaStream> {
	try {
		return await devices.getUserMedia({ [kind]: constraints(kind, id) });
	} catch (error) {
		if (id === null || !deviceGone(error)) throw error;
		return devices.getUserMedia({ [kind]: constraints(kind, null) });
	}
}

function refusalText(audioError: unknown, videoError: unknown, gotAudio: boolean, gotVideo: boolean): string | null {
	if (gotAudio && gotVideo) return null;
	const denied = [audioError, videoError].some((error) =>
		["NotAllowedError", "SecurityError", "PermissionDeniedError"].includes(deviceName(error)),
	);
	const missing = !gotAudio && !gotVideo;
	if (missing) {
		return denied
			? "The browser does not let this page use your microphone or camera. You can join to listen and watch. To talk, allow them in the settings of the site, then try again."
			: "No microphone or camera was found. You can join to listen and watch.";
	}
	if (!gotVideo) {
		return denied
			? "The browser does not let this page use your camera. You can join with audio only."
			: "No camera was found. You can join with audio only.";
	}
	return denied
		? "The browser does not let this page use your microphone. Others cannot hear you."
		: "No microphone was found. Others cannot hear you.";
}

/** True when this browser can make a call at all. */
export function canCall(): boolean {
	return typeof RTCPeerConnection === "function";
}

/** Asks for the microphone and the camera. Never throws: a refusal gives a text and fewer tracks. */
export async function openLocalMedia(
	want: { audio: boolean; video: boolean } = { audio: true, video: true },
	choice: DeviceChoice = NO_CHOICE,
): Promise<LocalMedia> {
	const stream = new MediaStream();
	const devices = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
	if (!devices?.getUserMedia) {
		return {
			stream,
			audio: null,
			video: null,
			problem:
				"This browser does not give this page a microphone or a camera. Open the link in a current browser over https.",
		};
	}
	// The ids of the saved devices now. Before the person allows a device, the browser gives no ids: the page then
	// opens the default devices first, and looks for the saved devices again after the prompt.
	const before = await listDevices();
	const ids = {
		audio: findDevice(before, "audioinput", choice.audio),
		video: findDevice(before, "videoinput", choice.video),
	};
	let audioError: unknown = null;
	let videoError: unknown = null;
	// One request for both shows one prompt. When it fails, ask for each device alone, so one refusal does not
	// stop the other device.
	if (want.audio && want.video) {
		try {
			const both = await devices.getUserMedia({
				audio: constraints("audio", ids.audio),
				video: constraints("video", ids.video),
			});
			for (const track of both.getTracks()) stream.addTrack(track);
		} catch (error) {
			audioError = error;
			videoError = error;
		}
	}
	if (want.audio && stream.getAudioTracks().length === 0) {
		try {
			const audio = await requestKind(devices, "audio", ids.audio);
			for (const track of audio.getAudioTracks()) stream.addTrack(track);
			audioError = null;
		} catch (error) {
			audioError = error;
		}
	}
	if (want.video && stream.getVideoTracks().length === 0) {
		try {
			const video = await requestKind(devices, "video", ids.video);
			for (const track of video.getVideoTracks()) stream.addTrack(track);
			videoError = null;
		} catch (error) {
			videoError = error;
		}
	}
	const after = (choice.audio && !ids.audio) || (choice.video && !ids.video) ? await listDevices() : [];
	for (const kind of ["audio", "video"] as const) {
		if (ids[kind] || !choice[kind]) continue;
		await putSavedDevice(stream, kind, findDevice(after, `${kind}input`, choice[kind]));
	}
	const audio = stream.getAudioTracks()[0] ?? null;
	const video = stream.getVideoTracks()[0] ?? null;
	return {
		stream,
		audio,
		video,
		problem: refusalText(audioError, videoError, audio !== null || !want.audio, video !== null || !want.video),
	};
}

/**
 * Puts the saved device in the stream in place of the default device of that kind. The default device stays when the
 * browser does not give the saved device.
 */
async function putSavedDevice(stream: MediaStream, kind: "audio" | "video", id: string | null): Promise<void> {
	const current = kind === "audio" ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
	if (!current || !id || current.getSettings().deviceId === id) return;
	try {
		const opened = await navigator.mediaDevices.getUserMedia({ [kind]: constraints(kind, id) });
		const track = opened.getTracks()[0];
		if (!track) return;
		current.stop();
		stream.removeTrack(current);
		stream.addTrack(track);
	} catch {
		// The default device stays.
	}
}

/** Opens the camera again after the person turned video off. Null when the browser refuses. */
export async function openCamera(saved: SavedDevice | null = null): Promise<MediaStreamTrack | null> {
	try {
		const id = saved ? findDevice(await listDevices(), "videoinput", saved) : null;
		const stream = await requestKind(navigator.mediaDevices, "video", id);
		return stream.getVideoTracks()[0] ?? null;
	} catch {
		return null;
	}
}

/**
 * Opens the microphone or the camera that the person selected. Throws a text for the person when the browser does
 * not give that device.
 */
export async function openDevice(kind: "audio" | "video", deviceId: string): Promise<MediaStreamTrack> {
	const noun = kind === "audio" ? "microphone" : "camera";
	try {
		const stream = await navigator.mediaDevices.getUserMedia({ [kind]: constraints(kind, deviceId) });
		const track = stream.getTracks()[0];
		if (track) return track;
	} catch (error) {
		const name = deviceName(error);
		if (["NotAllowedError", "SecurityError", "PermissionDeniedError"].includes(name)) {
			throw new Error(`The browser does not let this page use this ${noun}.`);
		}
		if (name === "NotReadableError" || name === "AbortError") {
			throw new Error(`The ${noun} did not start. A different app can use it now. Close that app, then try again.`);
		}
	}
	throw new Error(`The ${noun} is not connected now. Select a different ${noun}.`);
}

/** The microphones and the cameras of the browser. Empty when the browser does not list them. */
export async function listDevices(): Promise<MediaDeviceInfo[]> {
	try {
		return (await navigator.mediaDevices?.enumerateDevices?.()) ?? [];
	} catch {
		return [];
	}
}

/** True when this browser can share a screen. The browser of a phone cannot. */
export function canShareScreen(): boolean {
	return typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function";
}

/**
 * Asks the person for a screen, a window or a tab to share. Null when the person closed the prompt of the browser.
 * Throws a text for the person when the browser or the system refuses the capture.
 */
export async function openScreen(): Promise<MediaStreamTrack | null> {
	try {
		const stream = await navigator.mediaDevices.getDisplayMedia({
			video: { frameRate: { ideal: 15, max: 30 } },
			audio: false,
		});
		return stream.getVideoTracks()[0] ?? null;
	} catch (error) {
		const name = deviceName(error);
		// The system settings of a computer can refuse the capture for the browser. The browser then gives the same
		// error name as for a closed prompt, with a different message.
		if (name === "NotAllowedError" && /system/i.test((error as DOMException).message)) {
			throw new Error(
				"The system does not let the browser record your screen. Allow the browser in the privacy settings of the system, then try again.",
			);
		}
		if (name === "NotAllowedError" || name === "AbortError") return null;
		throw new Error("The browser could not share your screen. Try again, or select a different window.");
	}
}

/** Stops each track of a stream, so the browser turns off the camera light. */
export function stopMedia(stream: MediaStream | null): void {
	for (const track of stream?.getTracks() ?? []) track.stop();
}

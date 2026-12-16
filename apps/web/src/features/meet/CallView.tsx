import type { CallInfo, CallState, EndReason, LobbyEntry, MeetChatSend, RosterEntry } from "@asterra/contracts";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { ConfirmDialog } from "../../lib/ConfirmDialog.tsx";
import { Dialog } from "../../lib/Dialog.tsx";
import { Icon } from "../../lib/icons.tsx";
import { useOpenWork } from "../../lib/openWork.ts";
import { useToast } from "../../lib/toast.tsx";
import type { CallChatProps } from "./CallChat.tsx";
import { callApi } from "./callApi.ts";
import { DeviceSettings } from "./DeviceSettings.tsx";
import type { DeviceChoice, SavedDevice } from "./devicePrefs.ts";
import { canShareScreen, type LocalMedia, openCamera, openDevice, openScreen } from "./devices.ts";
import { GuestChat } from "./GuestChat.tsx";
import { MediaSession, type MediaStatus } from "./mediaSession.ts";
import { type MeetingWatch, watchMeeting } from "./signaling.ts";

// The chat of the call is a separate chunk with the chat editor. A guest has a small plain text panel
// (`GuestChat.tsx`), so a guest never loads the chunk.
// The chunk can fail to load: the connection is down, or a deploy removed the files of this version. The call
// state mounts the panel on each member page, so a failure must not stop the page of the call.
const CallChat = lazy(() =>
	import("./CallChat.tsx").then(
		(module) => ({ default: module.CallChat }),
		() => ({ default: CallChatUnavailable }),
	),
);

/** The panel when its chunk did not load. A reload leaves the call, so the person decides. */
function CallChatUnavailable({ open, onClose }: CallChatProps) {
	return (
		<aside className="meet-chat-panel" aria-label="In-call messages" hidden={!open}>
			<header className="meet-chat-header">
				<h2 className="meet-panel-title">In-call messages</h2>
				<button
					type="button"
					className="icon-button icon-button-small"
					aria-label="Close in-call messages"
					title="Close"
					onClick={onClose}
				>
					<Icon name="close" size={16} />
				</button>
			</header>
			<p className="meet-chat-note" role="alert">
				The messages did not load. The connection can be down, or a new version of Asterra is available. Reload the page
				and join the call again.
			</p>
		</aside>
	);
}

// The call: a tile for each participant, the controls of this participant, and for the host the lobby and the
// actions on each participant. The host actions are the operations of Meet, as for an agent. While a participant
// shares a screen, the screen has the large area, and the tiles are a strip next to it.

interface CallViewProps {
	code: string;
	info: CallInfo;
	token: string;
	local: LocalMedia | null;
	startMuted: boolean;
	startWithoutVideo: boolean;
	onLocal(media: LocalMedia): void;
	/** The microphone and the camera that the person chose. The parent saves a new choice. */
	choice: DeviceChoice;
	onChoice(choice: DeviceChoice): void;
	onOver(reason: EndReason | null): void;
}

const STATUS_TEXT: Partial<Record<MediaStatus, string>> = {
	connecting: "Connecting…",
	reconnecting: "Connection lost. Connecting again…",
	failed: "The call could not connect.",
};

export function CallView({
	code,
	info,
	token,
	local,
	startMuted,
	startWithoutVideo,
	onLocal,
	choice,
	onChoice,
	onOver,
}: CallViewProps) {
	const [state, setState] = useState<CallState | null>(null);
	const [remote, setRemote] = useState<ReadonlyMap<string, MediaStreamTrack>>(new Map());
	const [status, setStatus] = useState<MediaStatus>("connecting");
	const [muted, setMuted] = useState(startMuted || !local?.audio);
	const [videoOn, setVideoOnState] = useState(!startWithoutVideo && Boolean(local?.video));
	// The camera state now, for a step that waits: the camera can stop by itself in that time.
	const videoOnRef = useRef(videoOn);
	const setVideoOn = useCallback((on: boolean) => {
		videoOnRef.current = on;
		setVideoOnState(on);
	}, []);
	const [soundBlocked, setSoundBlocked] = useState(false);
	const [confirmEnd, setConfirmEnd] = useState(false);
	const [busy, setBusy] = useState(false);
	const [presenting, setPresenting] = useState(false);
	const [presentBusy, setPresentBusy] = useState(false);
	const [confirmPresent, setConfirmPresent] = useState(false);
	const [chatOpen, setChatOpen] = useState(false);
	const [chatUnread, setChatUnread] = useState(0);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [switching, setSwitching] = useState(false);
	const chatButton = useRef<HTMLButtonElement>(null);
	/** The rule that the host selected, until the call state has it. */
	const [sendWanted, setSendWanted] = useState<MeetChatSend | null>(null);
	/** The read of the changes of the guest panel, for a `chat` frame of the socket. */
	const guestSignal = useRef<() => void>(() => {});
	const session = useRef<MediaSession | null>(null);
	const watch = useRef<MeetingWatch | null>(null);
	const localRef = useRef(local);
	const overRef = useRef(onOver);
	overRef.current = onOver;
	const videoEndedRef = useRef<() => void>(() => {});
	const screenEndedRef = useRef<(reason: "ended" | "replaced") => void>(() => {});
	const toast = useToast();
	// A call is open work: the window does not load a new build by itself.
	useOpenWork("meet_call", true);
	const blockSound = useCallback(() => setSoundBlocked(true), []);

	useEffect(() => {
		const media = new MediaSession(code, token, {
			status: setStatus,
			track(trackId, track) {
				setRemote((previous) => new Map(previous).set(trackId, track));
			},
			removed(trackId) {
				setRemote((previous) => {
					const next = new Map(previous);
					next.delete(trackId);
					return next;
				});
			},
			videoEnded: () => videoEndedRef.current(),
			screenEnded: (reason) => screenEndedRef.current(reason),
		});
		session.current = media;
		const start = localRef.current;
		if (start?.video && startWithoutVideo) {
			start.video.stop();
			start.stream.removeTrack(start.video);
		}
		void media
			.start(
				{ audio: start?.audio ?? null, video: startWithoutVideo ? null : (start?.video ?? null) },
				startMuted || !start?.audio,
			)
			.catch((error: unknown) => {
				const status = (error as { status?: number }).status;
				if (status === 403 || status === 401) watch.current?.refresh();
				else media.restart();
			});
		watch.current = watchMeeting(code, token, {
			state(next) {
				setState(next);
				if (next.self.state === "admitted") media.serverSession(next.self.media_session, next.version);
				if (next.self.state === "admitted" && next.participants)
					media.follow(next.participants, next.self, next.version);
			},
			closed(reason) {
				media.close();
				overRef.current(reason);
			},
			chat: () => guestSignal.current(),
		});
		return () => {
			watch.current?.stop();
			media.close();
		};
	}, [code, token, startMuted, startWithoutVideo]);

	async function toggleMute() {
		const next = !muted;
		setMuted(next);
		try {
			await session.current?.setMuted(next);
		} catch (error) {
			toast({ message: errorMessage(error), tone: "error" });
		}
	}

	async function turnOffVideo(media: MediaSession) {
		setVideoOn(false);
		const current = localRef.current;
		if (current) {
			for (const track of current.stream.getVideoTracks()) current.stream.removeTrack(track);
			const next = { ...current, video: null };
			localRef.current = next;
			onLocal(next);
		}
		await media.stopVideo();
	}

	// A camera that stops by itself is the same as the button "Turn off camera".
	videoEndedRef.current = () => {
		const media = session.current;
		if (!media || !videoOn) return;
		void turnOffVideo(media).catch((error: unknown) => toast({ message: errorMessage(error), tone: "error" }));
	};

	async function toggleVideo() {
		const media = session.current;
		if (!media || busy || switching) return;
		setBusy(true);
		try {
			if (videoOn) {
				await turnOffVideo(media);
			} else {
				const track = await openCamera(choice.video);
				if (!track) {
					toast({ message: "The browser does not let this page use your camera." });
					return;
				}
				await media.startVideo(track);
				const current = localRef.current;
				const stream = current?.stream ?? new MediaStream();
				stream.addTrack(track);
				const next: LocalMedia = { stream, audio: current?.audio ?? null, video: track, problem: null };
				localRef.current = next;
				onLocal(next);
				setVideoOn(true);
			}
		} catch (error) {
			toast({ message: errorMessage(error), tone: "error" });
		} finally {
			setBusy(false);
		}
	}

	/**
	 * Sends the selected microphone or camera in place of the current one, and saves the choice of the person. While
	 * the camera is off, only the choice changes: the next "Turn on camera" opens that camera.
	 */
	async function selectDevice(kind: "audio" | "video", device: SavedDevice) {
		const media = session.current;
		if (!media || switching || (kind === "video" && busy)) return;
		if (kind === "video" && !videoOn) {
			onChoice({ ...choice, video: device });
			return;
		}
		setSwitching(true);
		try {
			const track = await openDevice(kind, device.id);
			if (kind === "video" && !videoOnRef.current) {
				// The camera stopped by itself while the new camera opened. The camera stays off, with the new choice.
				track.stop();
				onChoice({ ...choice, video: { id: device.id, label: track.label || device.label } });
				return;
			}
			await media.switchTrack(kind, track);
			const current = localRef.current;
			const stream = current?.stream ?? new MediaStream();
			const old = current?.[kind] ?? null;
			if (old) stream.removeTrack(old);
			stream.addTrack(track);
			const next: LocalMedia = {
				stream,
				audio: kind === "audio" ? track : (current?.audio ?? null),
				video: kind === "video" ? track : (current?.video ?? null),
				problem: null,
			};
			localRef.current = next;
			onLocal(next);
			onChoice({ ...choice, [kind]: { id: device.id, label: track.label || device.label } });
		} catch (error) {
			toast({ message: errorMessage(error), tone: "error" });
		} finally {
			setSwitching(false);
		}
	}

	async function stopPresenting() {
		setPresenting(false);
		try {
			await session.current?.stopScreen();
		} catch (error) {
			toast({ message: errorMessage(error), tone: "error" });
		}
	}

	// The screen share can stop without the button of this page.
	screenEndedRef.current = (reason) => {
		if (reason === "ended") {
			// The person used the control of the browser, or closed the shared window.
			void stopPresenting();
			return;
		}
		setPresenting(false);
		toast({ message: "A different participant presents now. Your screen share stopped." });
	};

	/** Asks for a screen and shares it. `takeOver` stops the screen share of a different participant. */
	async function present(takeOver: boolean) {
		const media = session.current;
		if (!media || presentBusy) return;
		setPresentBusy(true);
		try {
			// The browser shows its prompt only from a click, so this call comes first.
			const track = await openScreen();
			if (!track) return;
			const result = await media.startScreen(track, takeOver);
			if (result === "refused") {
				toast({ message: "A different participant started to present. Select Present now again to present instead." });
			}
			// The person can stop the capture with the control of the browser before the server has the track.
			if (result === "started" && track.readyState === "live") setPresenting(true);
		} catch (error) {
			toast({ message: errorMessage(error), tone: "error" });
		} finally {
			setPresentBusy(false);
		}
	}

	async function leave() {
		watch.current?.stop();
		try {
			await callApi.leave(code, token);
		} catch {
			// The server drops an absent participant later.
		}
		session.current?.close();
		onOver("left");
	}

	/** The host sets who can send in-call messages: each participant, or only the host. */
	async function setChatSend(everyone: boolean) {
		const value: MeetChatSend = everyone ? "everyone" : "host";
		setSendWanted(value);
		try {
			await api.call("meet.update_meeting", { code, chat_send: value });
			watch.current?.refresh();
		} catch (error) {
			setSendWanted(null);
			toast({ message: errorMessage(error), tone: "error" });
		}
	}

	async function decide(entry: { id: string }, decision: "admit" | "deny" | "remove") {
		try {
			const input = { code, participant_id: entry.id };
			if (decision === "admit") await api.call("meet.admit_participant", input);
			else if (decision === "deny") await api.call("meet.deny_participant", input);
			else await api.call("meet.remove_participant", input);
			watch.current?.refresh();
		} catch (error) {
			toast({ message: errorMessage(error), tone: "error" });
		}
	}

	const self = state?.self;
	const isHost = self?.role === "host";
	const others = (state?.participants ?? []).filter((entry) => entry.id !== self?.id);
	const lobby = state?.lobby ?? [];
	// The meeting has one screen share at one time. This participant, or one of the others, presents.
	const presenter = presenting
		? null
		: (others.find((entry) => entry.tracks.some((track) => track.kind === "screen")) ?? null);
	const staged = presenting || presenter !== null;
	const notice = STATUS_TEXT[status];
	// A member of the organization has the chat room of the call. The panel mounts when the person opens it, or when
	// the call has a room: then it joins the room and counts the new messages. An admitted guest has the plain text
	// panel when the server sends `guest_chat`: that panel is always mounted, to count the new messages.
	const chatRoomId = state?.chat?.room_id ?? null;
	const chatCanSend = state?.chat?.can_send ?? null;
	const memberChat = self?.state === "admitted" && self.kind === "member";
	const guestChat = self?.state === "admitted" && self.kind === "guest" ? (state?.guest_chat ?? null) : null;
	const hasChat = memberChat || guestChat !== null;
	const chatMounted = memberChat && (chatOpen || chatRoomId !== null);
	// The server sends `chat_send` only to the host, and not for the call of a chat room.
	const chatSend = isHost && info.origin !== "chat" ? (state?.chat_send ?? null) : null;
	useEffect(() => {
		if (chatSend !== null && chatSend === sendWanted) setSendWanted(null);
	}, [chatSend, sendWanted]);
	const closeChat = () => {
		// The close button goes away with the panel. The focus goes to the chat button.
		setChatOpen(false);
		chatButton.current?.focus();
	};

	return (
		<main className="meet-page meet-call">
			<header className="meet-call-header">
				<h1 className="meet-call-title">{info.title || "Meeting"}</h1>
				<span className="meet-muted">
					{others.length + 1} {others.length === 0 ? "participant" : "participants"}
				</span>
			</header>
			{notice && (
				<div className={`meet-banner${status === "failed" ? " meet-banner-error" : ""}`} role="status">
					{notice}
					{status === "failed" && (
						<button type="button" className="button button-small" onClick={() => session.current?.restart()}>
							Try again
						</button>
					)}
				</div>
			)}
			{soundBlocked && (
				<div className="meet-banner" role="status">
					The browser blocked the sound of the call.
					<button
						type="button"
						className="button button-small"
						onClick={() => {
							for (const element of document.querySelectorAll<HTMLAudioElement>("audio.meet-audio")) {
								void element.play().catch(() => {});
							}
							setSoundBlocked(false);
						}}
					>
						Turn on sound
					</button>
				</div>
			)}
			<div className="meet-body">
				{presenting && (
					<section className="meet-stage" aria-label="Your screen share">
						<div className="meet-stage-note">
							<Icon name="system" size={32} />
							<p>You present your screen to each participant.</p>
							<button type="button" className="button" onClick={() => void stopPresenting()}>
								Stop presenting
							</button>
						</div>
					</section>
				)}
				{presenter && <ScreenStage entry={presenter} remote={remote} />}
				<section
					className={`meet-grid ${staged ? "meet-grid-strip" : `meet-grid-${Math.min(others.length + 1, 9)}`}`}
					aria-label="Participants"
				>
					<SelfTile name={self?.display_name ?? "You"} video={videoOn ? (local?.video ?? null) : null} muted={muted} />
					{others.map((entry) => (
						<RemoteTile
							key={entry.id}
							entry={entry}
							remote={remote}
							canRemove={isHost && entry.role !== "host"}
							onRemove={() => void decide(entry, "remove")}
							onSoundBlocked={blockSound}
						/>
					))}
				</section>
				{isHost && lobby.length > 0 && (
					<LobbyPanel lobby={lobby} onDecide={(entry, decision) => void decide(entry, decision)} />
				)}
				{chatMounted && (
					<Suspense fallback={null}>
						<CallChat
							code={code}
							roomId={chatRoomId}
							open={chatOpen}
							canSend={chatCanSend}
							onUnread={setChatUnread}
							onClose={closeChat}
						/>
					</Suspense>
				)}
				{guestChat && (
					<GuestChat
						code={code}
						token={token}
						canSend={guestChat.can_send}
						open={chatOpen}
						signal={guestSignal}
						onUnread={setChatUnread}
						onClose={closeChat}
					/>
				)}
			</div>
			<footer className="meet-controls meet-call-controls">
				<button
					type="button"
					className={`meet-round${muted ? " meet-round-off" : ""}`}
					aria-pressed={muted}
					disabled={!local?.audio}
					onClick={() => void toggleMute()}
				>
					<Icon name={muted ? "microphoneOff" : "microphone"} />
					<span className="visually-hidden">{muted ? "Unmute" : "Mute"}</span>
				</button>
				<button
					type="button"
					className={`meet-round${videoOn ? "" : " meet-round-off"}`}
					aria-pressed={!videoOn}
					disabled={busy || switching}
					onClick={() => void toggleVideo()}
				>
					<Icon name={videoOn ? "video" : "videoOff"} />
					<span className="visually-hidden">{videoOn ? "Turn off camera" : "Turn on camera"}</span>
				</button>
				{(presenting || canShareScreen()) && (
					<button
						type="button"
						className="meet-round meet-round-present"
						aria-pressed={presenting}
						disabled={presentBusy}
						onClick={() => {
							if (presenting) void stopPresenting();
							else if (presenter) setConfirmPresent(true);
							else void present(false);
						}}
					>
						<Icon name="system" />
						<span className="visually-hidden">{presenting ? "Stop presenting" : "Present now"}</span>
					</button>
				)}
				{hasChat && (
					<button
						ref={chatButton}
						type="button"
						className="meet-round meet-round-chat"
						aria-pressed={chatOpen}
						onClick={() => setChatOpen((current) => !current)}
					>
						<Icon name="chat" />
						<span className="visually-hidden">
							{chatOpen ? "Close in-call messages" : "Open in-call messages"}
							{!chatOpen && chatUnread > 0 ? ` (${chatUnread} new)` : ""}
						</span>
						{!chatOpen && chatUnread > 0 && <span className="meet-round-dot" aria-hidden="true" />}
					</button>
				)}
				<button
					type="button"
					className="meet-round"
					aria-haspopup="dialog"
					title="Settings"
					onClick={() => setSettingsOpen(true)}
				>
					<Icon name="settings" />
					<span className="visually-hidden">Settings</span>
				</button>
				<button type="button" className="meet-round meet-round-leave" onClick={() => void leave()}>
					<Icon name="callEnd" />
					<span className="visually-hidden">Leave call</span>
				</button>
				{chatSend !== null && (
					<label className="meet-chat-switch">
						<input
							type="checkbox"
							checked={(sendWanted ?? chatSend) === "everyone"}
							disabled={sendWanted !== null}
							onChange={(event) => void setChatSend(event.target.checked)}
						/>
						Let everyone send messages
					</label>
				)}
				{isHost && (
					<button type="button" className="button button-danger" onClick={() => setConfirmEnd(true)}>
						End call for everyone
					</button>
				)}
			</footer>
			{settingsOpen && (
				<Dialog
					title="Settings"
					description="Select the microphone and the camera for calls. This browser keeps your choice."
					onClose={() => setSettingsOpen(false)}
					className="dialog-small"
				>
					<div className="dialog-body">
						<DeviceSettings
							audio={local?.audio ?? null}
							video={videoOn ? (local?.video ?? null) : null}
							videoOff={!videoOn}
							choice={choice}
							onAudio={(device) => void selectDevice("audio", device)}
							onVideo={(device) => void selectDevice("video", device)}
							disabled={switching || busy}
							autoFocus
						/>
					</div>
				</Dialog>
			)}
			{confirmEnd && (
				<ConfirmDialog
					title="End the call for everyone?"
					confirmLabel="End call"
					danger
					onConfirm={async () => {
						await api.call("meet.end_meeting", { code });
					}}
					onClose={() => setConfirmEnd(false)}
				>
					{info.origin === "calendar"
						? "Each participant leaves the call. The link of the calendar event still works: remove the link or delete the event to stop it."
						: "Each participant leaves the call, and nobody can join again with this link."}
				</ConfirmDialog>
			)}
			{confirmPresent && (
				<ConfirmDialog
					title="Present your screen?"
					confirmLabel="Present now"
					onConfirm={async () => {
						// The dialog closes at once. The prompt of the browser comes next, and it can stay open for a long time.
						void present(true);
					}}
					onClose={() => setConfirmPresent(false)}
				>
					{presenter
						? `${presenter.display_name} presents now. When you present, the screen share of ${presenter.display_name} stops.`
						: "No other participant presents now."}
				</ConfirmDialog>
			)}
		</main>
	);
}

function SelfTile({ name, video, muted }: { name: string; video: MediaStreamTrack | null; muted: boolean }) {
	const ref = useRef<HTMLVideoElement>(null);
	useEffect(() => {
		if (ref.current) ref.current.srcObject = video ? new MediaStream([video]) : null;
	}, [video]);
	return (
		<figure className="meet-tile" data-self="true">
			{video ? (
				<video ref={ref} className="meet-video meet-mirror" autoPlay playsInline muted aria-label="Your camera" />
			) : (
				<div className="meet-avatar" aria-hidden="true">
					{initials(name)}
				</div>
			)}
			<figcaption className="meet-tile-name">
				{name} (you){muted && <Icon name="microphoneOff" size={16} className="meet-tile-muted" />}
			</figcaption>
		</figure>
	);
}

interface RemoteTileProps {
	entry: RosterEntry;
	remote: ReadonlyMap<string, MediaStreamTrack>;
	canRemove: boolean;
	onRemove(): void;
	onSoundBlocked(): void;
}

function RemoteTile({ entry, remote, canRemove, onRemove, onSoundBlocked }: RemoteTileProps) {
	const videoRef = useRef<HTMLVideoElement>(null);
	const audioRef = useRef<HTMLAudioElement>(null);
	const videoId = entry.tracks.find((track) => track.kind === "video")?.id;
	const audioId = entry.tracks.find((track) => track.kind === "audio")?.id;
	const video = videoId ? (remote.get(videoId) ?? null) : null;
	const audio = audioId ? (remote.get(audioId) ?? null) : null;

	useEffect(() => {
		if (videoRef.current) videoRef.current.srcObject = video ? new MediaStream([video]) : null;
	}, [video]);
	useEffect(() => {
		const element = audioRef.current;
		if (!element) return;
		element.srcObject = audio ? new MediaStream([audio]) : null;
		if (audio) element.play().catch(() => onSoundBlocked());
	}, [audio, onSoundBlocked]);

	return (
		<figure className="meet-tile" data-participant={entry.id}>
			{video ? (
				<video
					ref={videoRef}
					className="meet-video"
					autoPlay
					playsInline
					muted
					aria-label={`Video of ${entry.display_name}`}
				/>
			) : (
				<div className="meet-avatar" aria-hidden="true">
					{initials(entry.display_name)}
				</div>
			)}
			{/* biome-ignore lint/a11y/useMediaCaption: live call audio has no caption track */}
			<audio ref={audioRef} className="meet-audio" autoPlay />
			<figcaption className="meet-tile-name">
				{entry.display_name}
				{entry.kind === "guest" && <span className="meet-badge">Guest</span>}
				{entry.role === "host" && <span className="meet-badge">Host</span>}
				{entry.audio_muted && <Icon name="microphoneOff" size={16} className="meet-tile-muted" />}
				{!entry.connected && <span className="meet-badge">Connection lost</span>}
			</figcaption>
			{canRemove && (
				<button type="button" className="button button-small meet-tile-action" onClick={onRemove}>
					Remove<span className="visually-hidden"> {entry.display_name}</span>
				</button>
			)}
		</figure>
	);
}

/** The screen that a different participant shares: the large area of the call. */
function ScreenStage({ entry, remote }: { entry: RosterEntry; remote: ReadonlyMap<string, MediaStreamTrack> }) {
	const ref = useRef<HTMLVideoElement>(null);
	const screenId = entry.tracks.find((track) => track.kind === "screen")?.id;
	const screen = screenId ? (remote.get(screenId) ?? null) : null;
	useEffect(() => {
		if (ref.current) ref.current.srcObject = screen ? new MediaStream([screen]) : null;
	}, [screen]);
	return (
		<figure className="meet-stage" data-presenter={entry.id}>
			{screen ? (
				<video
					ref={ref}
					className="meet-video"
					autoPlay
					playsInline
					muted
					aria-label={`Screen of ${entry.display_name}`}
				/>
			) : (
				<div className="meet-stage-note">
					<Icon name="system" size={32} />
					<p>The screen loads…</p>
				</div>
			)}
			<figcaption className="meet-tile-name">
				{entry.display_name} presents
				{entry.kind === "guest" && <span className="meet-badge">Guest</span>}
			</figcaption>
		</figure>
	);
}

function LobbyPanel({
	lobby,
	onDecide,
}: {
	lobby: readonly LobbyEntry[];
	onDecide(entry: LobbyEntry, decision: "admit" | "deny"): void;
}) {
	return (
		<aside className="meet-lobby-panel" aria-label="Waiting to join">
			<h2 className="meet-panel-title">Waiting to join ({lobby.length})</h2>
			<ul className="meet-lobby-list">
				{lobby.map((entry) => (
					<li key={entry.id} className="meet-lobby-entry">
						<span className="meet-lobby-name">
							{entry.display_name}
							{entry.kind === "guest" && <span className="meet-badge">Guest</span>}
						</span>
						<span className="meet-lobby-actions">
							<button
								type="button"
								className="button button-small button-primary"
								onClick={() => onDecide(entry, "admit")}
							>
								Admit<span className="visually-hidden"> {entry.display_name}</span>
							</button>
							<button type="button" className="button button-small" onClick={() => onDecide(entry, "deny")}>
								Deny<span className="visually-hidden"> {entry.display_name}</span>
							</button>
						</span>
					</li>
				))}
			</ul>
		</aside>
	);
}

function initials(name: string): string {
	const parts = name.trim().split(/\s+/).filter(Boolean);
	const letters = parts.length > 1 ? [parts[0], parts.at(-1)] : [parts[0]];
	return letters
		.map((part) => part?.[0] ?? "")
		.join("")
		.toUpperCase();
}

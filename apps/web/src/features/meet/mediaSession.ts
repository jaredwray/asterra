import type { IceServer, MeetTrackKind, RosterEntry, SelfState } from "@asterra/contracts";
import { callApi } from "./callApi.ts";

// The media of one participant: one RTCPeerConnection to the Cloudflare Realtime SFU, which sends the local tracks
// and receives the tracks of the others. The browser never talks to the SFU API: each step goes through Asterra,
// which checks that the participant is admitted. The connection never restarts ICE: the SFU has no ICE restart. On
// a lost connection, the session starts again with a new connection, and sends and receives the same tracks.

export type MediaStatus = "idle" | "connecting" | "connected" | "reconnecting" | "failed";

export interface MediaEvents {
	status(status: MediaStatus): void;
	/** A remote track arrived, or it changed after a new session. */
	track(trackId: string, track: MediaStreamTrack): void;
	/** A remote track is gone. */
	removed(trackId: string): void;
	/** The camera stopped by itself: the person removed the device, or the browser took the permission away. */
	videoEnded(): void;
	/**
	 * The screen share stopped, and the person did not use the button of the page. `ended`: the person used the
	 * control of the browser, or closed the shared window. The page then calls `stopScreen`. `replaced`: the server
	 * stopped it, because a different participant presents now. The session stopped the capture already.
	 */
	screenEnded(reason: "ended" | "replaced"): void;
}

const GATHER_MS = 3000;
const DISCONNECTED_MS = 5000;
const RETRY_DELAYS = [500, 1000, 2000, 4000, 8000];

async function gathered(pc: RTCPeerConnection): Promise<void> {
	if (pc.iceGatheringState === "complete") return;
	await new Promise<void>((done) => {
		const timer = setTimeout(done, GATHER_MS);
		const check = () => {
			if (pc.iceGatheringState === "complete") {
				clearTimeout(timer);
				pc.removeEventListener("icegatheringstatechange", check);
				done();
			}
		};
		pc.addEventListener("icegatheringstatechange", check);
	});
}

function toRtcServers(servers: readonly IceServer[]): RTCIceServer[] {
	return servers.map((server) => ({
		urls: server.urls,
		...(server.username === undefined ? {} : { username: server.username }),
		...(server.credential === undefined ? {} : { credential: server.credential }),
	}));
}

/**
 * What a page does with the session of the server (`media_session` of a state at `version`). `local` is the session
 * of the page (0: none), and `confirmed` the version of the newest state that showed it. A newer state than that one
 * with no session means that the server ended the session: the page makes a new one. An older state does nothing.
 */
export function sessionCheck(
	local: number,
	confirmed: number,
	server: number | null,
	version: number,
): { restart: boolean; confirmed: number } {
	if (local === 0) return { restart: false, confirmed };
	if (server === local) return { restart: false, confirmed: Math.max(confirmed, version) };
	if (server === null && confirmed > 0 && version > confirmed) return { restart: true, confirmed: 0 };
	return { restart: false, confirmed };
}

/** The screen track that the server made for this page, and the version of the first call state that shows it. */
export interface SentScreen {
	id: string;
	version: number;
}

/**
 * True when the server stopped the screen share of this page: a state that is not older than the push does not show
 * the track in the roster entry of this participant. A state from before the push says nothing.
 */
export function screenLost(sent: SentScreen | null, ownTrackIds: readonly string[], version: number): boolean {
	return sent !== null && version >= sent.version && !ownTrackIds.includes(sent.id);
}

export class MediaSession {
	private pc: RTCPeerConnection | null = null;
	private session = 0;
	/** The version of the newest state that showed `session` at the server, or 0. */
	private confirmed = 0;
	private queue: Promise<unknown> = Promise.resolve();
	private closed = false;
	private generation = 0;
	private status: MediaStatus = "idle";
	private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
	/** True while a restart is in the queue or runs. A second request then only asks for one more round. */
	private restarting = false;
	private restartAgain = false;
	/** The mute state that the person chose. The server gets it after each new session. */
	private muted = false;
	/** The local tracks to send. A null track is not sent. `screen` is the capture of a screen, a window or a tab. */
	private local: Record<MeetTrackKind, MediaStreamTrack | null> = { audio: null, video: null, screen: null };
	/** The transceiver of each local kind in the current connection. */
	private senders = new Map<MeetTrackKind, RTCRtpTransceiver>();
	/** The screen track of this page at the server, or null. Each new connection sends the screen again. */
	private sentScreen: SentScreen | null = null;
	/** The entry of this participant in the newest roster: its track ids, the version, and the session of the server. */
	private ownRoster: { trackIds: string[]; version: number; session: number | null } | null = null;
	/** The remote tracks that the connection receives now: track id to mid. */
	private pulled = new Map<string, string>();
	/** The remote tracks that the roster has now. */
	private wanted = new Set<string>();

	private readonly code: string;
	private readonly token: string;
	private readonly events: MediaEvents;

	constructor(code: string, token: string, events: MediaEvents) {
		this.code = code;
		this.token = token;
		this.events = events;
	}

	private setStatus(status: MediaStatus): void {
		if (this.status === status) return;
		this.status = status;
		this.events.status(status);
	}

	/** Runs `step` after the earlier steps. The SFU needs the changes of one session in order. */
	private run<T>(step: () => Promise<T>): Promise<T> {
		const next = this.queue.catch(() => undefined).then(step);
		this.queue = next.catch(() => undefined);
		return next;
	}

	/** Starts the media with the local tracks and the mute state. Each later step waits for it. */
	start(local: { audio: MediaStreamTrack | null; video: MediaStreamTrack | null }, muted: boolean): Promise<void> {
		this.local = { ...local, screen: null };
		this.muted = muted;
		// A track from an earlier call can be off. The track must agree with the state that the page shows.
		if (local.audio) local.audio.enabled = !muted;
		if (local.video) this.watchVideo(local.video);
		return this.run(() => this.connect(false));
	}

	/** Tells the page when the camera stops by itself. A stop by `stopVideo` does not cause this event. */
	private watchVideo(track: MediaStreamTrack): void {
		track.addEventListener("ended", () => {
			if (this.local.video === track && !this.closed) this.events.videoEnded();
		});
	}

	/** A new SFU session and a new connection. It sends the local tracks and receives the wanted tracks again. */
	private async connect(again: boolean): Promise<void> {
		if (this.closed) return;
		const generation = ++this.generation;
		this.setStatus(again ? "reconnecting" : "connecting");
		this.pc?.close();
		this.pc = null;
		this.senders.clear();
		// The server dropped the tracks of the old session. The roster says nothing about the screen until the new push.
		this.sentScreen = null;
		for (const trackId of this.pulled.keys()) this.events.removed(trackId);
		this.pulled.clear();
		const started = await callApi.session(this.code, this.token);
		if (this.closed || generation !== this.generation) return;
		this.session = started.session;
		const pc = new RTCPeerConnection({ iceServers: toRtcServers(started.ice_servers), bundlePolicy: "max-bundle" });
		this.pc = pc;
		pc.addEventListener("connectionstatechange", () => this.watch(pc, generation));
		const kinds = (["audio", "video", "screen"] as const).filter((kind) => this.local[kind] !== null);
		const made = await this.publish(kinds);
		// A different participant started to present while this page had no connection.
		if (kinds.includes("screen") && !made.has("screen")) {
			await this.release("screen");
			this.events.screenEnded("replaced");
		}
		await this.pull();
		// A new participant row and a new session start with the microphone on at the server. Send the real state
		// each time, so the others never see an open microphone for a person who is muted.
		await callApi.mediaState(this.code, this.token, this.muted || !this.local.audio);
		if (pc.connectionState === "connected") this.setStatus("connected");
	}

	private watch(pc: RTCPeerConnection, generation: number): void {
		if (generation !== this.generation || this.closed) return;
		const state = pc.connectionState;
		if (state === "connected") {
			if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
			this.disconnectTimer = null;
			this.setStatus("connected");
		} else if (state === "failed" || state === "closed") {
			// Only an old connection closes on purpose, and it has an old generation. A close of the current one is a loss.
			this.restart();
		} else if (state === "disconnected" && !this.disconnectTimer) {
			this.disconnectTimer = setTimeout(() => {
				this.disconnectTimer = null;
				if (generation === this.generation && pc.connectionState !== "connected") this.restart();
			}, DISCONNECTED_MS);
		}
	}

	/** Starts again after a lost connection or a failed step, with a few tries. */
	restart(): void {
		if (this.closed) return;
		if (this.restarting) {
			this.restartAgain = true;
			return;
		}
		this.restarting = true;
		void this.run(async () => {
			try {
				do {
					this.restartAgain = false;
					await this.reconnect();
				} while (this.restartAgain && !this.closed && this.status !== "failed");
			} finally {
				this.restarting = false;
			}
		});
	}

	private async reconnect(): Promise<void> {
		for (const delay of RETRY_DELAYS) {
			if (this.closed) return;
			try {
				await this.connect(true);
				return;
			} catch (error) {
				// A participant that the host removed, or a meeting that ended, cannot start again.
				if (isFinal(error)) {
					this.setStatus("failed");
					return;
				}
				await new Promise((done) => setTimeout(done, delay));
			}
		}
		this.setStatus("failed");
	}

	/**
	 * A step failed in the middle of an exchange with the SFU. The connection and the server can then disagree: a
	 * local offer without an answer, or an offer of the SFU that waits. Only a new session puts that right.
	 */
	private recover(error: unknown): void {
		if (!isFinal(error)) this.restart();
	}

	/**
	 * Sends local tracks of these kinds in new transceivers. Returns the kinds that the server made: the server
	 * refuses a screen track while a different participant presents, unless `takeOver` is true.
	 */
	private async publish(kinds: readonly MeetTrackKind[], takeOver = false): Promise<Set<MeetTrackKind>> {
		const pc = this.pc;
		if (!pc || kinds.length === 0) return new Set();
		const added: { kind: MeetTrackKind; transceiver: RTCRtpTransceiver }[] = [];
		for (const kind of kinds) {
			const track = this.local[kind];
			if (!track) continue;
			const transceiver = pc.addTransceiver(track, { direction: "sendonly" });
			this.senders.set(kind, transceiver);
			added.push({ kind, transceiver });
		}
		if (added.length === 0) return new Set();
		await pc.setLocalDescription(await pc.createOffer());
		await gathered(pc);
		const result = await callApi.publish(this.code, this.token, {
			session: this.session,
			offer: { sdp: pc.localDescription?.sdp ?? "" },
			tracks: added.map(({ kind, transceiver }) => ({ mid: transceiver.mid ?? "", kind })),
			...(takeOver ? { take_over: true } : {}),
		});
		await pc.setRemoteDescription({ type: "answer", sdp: result.answer.sdp });
		const made = new Set(result.tracks.map((track) => track.kind));
		const screen = result.tracks.find((track) => track.kind === "screen");
		if (screen) {
			const sent = { id: screen.id, version: result.version };
			// The state of a take over can come on the socket before this answer. No later state then tells the page,
			// so the newest roster decides now: the server stopped the screen track already.
			const own = this.ownRoster;
			if (own && own.session === this.session && screenLost(sent, own.trackIds, own.version)) made.delete("screen");
			else this.sentScreen = sent;
		}
		return made;
	}

	/**
	 * Stops the local track of a kind, and takes it out of the connection. The transceiver stays, without media. The
	 * server is not told: the caller does that, or the server has no such track.
	 */
	private async release(kind: "video" | "screen"): Promise<RTCRtpTransceiver | null> {
		const transceiver = this.senders.get(kind) ?? null;
		const track = this.local[kind];
		this.local[kind] = null;
		if (kind === "screen") this.sentScreen = null;
		track?.stop();
		if (!transceiver || !this.pc) return null;
		this.senders.delete(kind);
		await transceiver.sender.replaceTrack(null);
		transceiver.direction = "inactive";
		return transceiver;
	}

	/** Changes the remote tracks to receive, from the roster of the meeting. */
	/**
	 * Compares the session of the page with the session that the server has (`media_session` of a state). When a newer
	 * state than the one that confirmed the session says that the server has none, the server ended it, for example
	 * after a change of the SFU app: the page makes a new session. An older state cannot start a restart.
	 */
	serverSession(session: number | null, version: number): void {
		if (this.closed) return;
		const check = sessionCheck(this.session, this.confirmed, session, version);
		this.confirmed = check.confirmed;
		if (check.restart) this.restart();
	}

	follow(roster: readonly RosterEntry[], self: SelfState, version: number): void {
		const next = new Set<string>();
		for (const entry of roster) {
			if (entry.id === self.id) {
				// With a different session at the server, or none, the page connects again and sends the screen again.
				// With the session of the page, a screen track that is gone was stopped by the server.
				const own = { trackIds: entry.tracks.map((track) => track.id), version, session: self.media_session };
				this.ownRoster = own;
				if (own.session === this.session && screenLost(this.sentScreen, own.trackIds, version)) this.screenReplaced();
				continue;
			}
			for (const track of entry.tracks) next.add(track.id);
		}
		this.wanted = next;
		for (const trackId of [...this.pulled.keys()]) {
			if (!next.has(trackId)) {
				// The server closed the pull on the SFU. The transceiver stays, without media.
				this.pulled.delete(trackId);
				this.events.removed(trackId);
			}
		}
		if ([...next].some((trackId) => !this.pulled.has(trackId))) {
			void this.run(() => this.pull()).catch((error: unknown) => this.recover(error));
		}
	}

	private async pull(): Promise<void> {
		const pc = this.pc;
		if (!pc) return;
		const missing = [...this.wanted].filter((trackId) => !this.pulled.has(trackId));
		if (missing.length === 0) return;
		const result = await callApi.subscribe(this.code, this.token, { session: this.session, track_ids: missing });
		if (result.offer) {
			await pc.setRemoteDescription({ type: "offer", sdp: result.offer.sdp });
			await pc.setLocalDescription(await pc.createAnswer());
			await gathered(pc);
			await callApi.answer(this.code, this.token, {
				session: this.session,
				answer: { sdp: pc.localDescription?.sdp ?? "" },
			});
		}
		for (const { id, mid } of result.tracks) {
			const transceiver = pc.getTransceivers().find((item) => item.mid === mid);
			if (!transceiver || !this.wanted.has(id)) continue;
			this.pulled.set(id, mid);
			this.events.track(id, transceiver.receiver.track);
		}
	}

	/** Mutes or unmutes the microphone. The track keeps sending silence, so the SFU keeps it. */
	async setMuted(muted: boolean): Promise<void> {
		this.muted = muted;
		if (this.local.audio) this.local.audio.enabled = !muted;
		await callApi.mediaState(this.code, this.token, muted || !this.local.audio);
	}

	/** Stops the camera: the others stop receiving it, and the camera light goes off. */
	stopVideo(): Promise<void> {
		return this.stopLocal("video");
	}

	/** Stops the screen share: the others stop receiving it, and the browser stops the capture. */
	stopScreen(): Promise<void> {
		return this.stopLocal("screen");
	}

	private async stopLocal(kind: "video" | "screen"): Promise<void> {
		await this.run(async () => {
			if (!(await this.release(kind))) return;
			try {
				await callApi.unpublish(this.code, this.token, { session: this.session, kinds: [kind] });
			} catch (error) {
				// The server still has the track. A new session has no track of this kind.
				this.recover(error);
				throw error;
			}
		});
	}

	/** The server stopped the screen share of this page: a different participant presents now. */
	private screenReplaced(): void {
		this.sentScreen = null;
		this.events.screenEnded("replaced");
		void this.run(() => this.release("screen")).catch((error: unknown) => this.recover(error));
	}

	/**
	 * Sends the capture of a screen, a window or a tab. `takeOver` stops the screen share of a different participant.
	 * `refused`: a different participant presents, and `takeOver` is false or that participant started later. `closed`:
	 * the page left the call while the prompt of the browser was open, or the capture ended before this step ran. For
	 * both, the capture stops. When the step fails, the capture stops and no later session sends the track.
	 */
	async startScreen(track: MediaStreamTrack, takeOver: boolean): Promise<"started" | "refused" | "closed"> {
		return this.run(async () => {
			// The step can wait in the queue, for example behind a new connection. The person can stop the capture
			// with the control of the browser in that time, before the listener below exists.
			if (this.closed || track.readyState !== "live") {
				track.stop();
				return "closed";
			}
			// The picture of a screen has text. The browser then keeps the resolution and lowers the frame rate.
			track.contentHint = "detail";
			this.local.screen = track;
			track.addEventListener("ended", () => {
				if (this.local.screen === track && !this.closed) this.events.screenEnded("ended");
			});
			// Without a connection, the next connection sends the screen.
			if (!this.pc) return "started";
			try {
				const made = await this.publish(["screen"], takeOver);
				if (made.has("screen")) return "started";
				await this.release("screen");
				return "refused";
			} catch (error) {
				this.failedStart("screen", track);
				this.recover(error);
				throw error;
			}
		});
	}

	/** Puts the session back after a push of a new local track failed. */
	private failedStart(kind: MeetTrackKind, track: MediaStreamTrack): void {
		this.local[kind] = null;
		if (kind === "screen") this.sentScreen = null;
		track.stop();
		const transceiver = this.senders.get(kind);
		this.senders.delete(kind);
		try {
			transceiver?.stop();
		} catch {
			// The connection closed already.
		}
	}

	/** Sends a new camera track. When the step fails, the camera stops and no later session sends the track. */
	async startVideo(track: MediaStreamTrack): Promise<void> {
		await this.run(async () => {
			this.local.video = track;
			this.watchVideo(track);
			try {
				await this.publish(["video"]);
			} catch (error) {
				this.failedStart("video", track);
				this.recover(error);
				throw error;
			}
		});
	}

	/**
	 * Sends a different microphone or camera. With a track of this kind in the connection, the transceiver changes its
	 * source with no new offer, so the track at the server and the pulls of the others stay. With no such track, the
	 * session sends a new track. The old track stops. When the step fails, the new track stops, and the old track
	 * stays when the transceiver still sends it.
	 */
	async switchTrack(kind: "audio" | "video", track: MediaStreamTrack): Promise<void> {
		await this.run(async () => {
			if (this.closed) {
				track.stop();
				return;
			}
			const old = this.local[kind];
			// A new microphone keeps the mute state that the person chose.
			if (kind === "audio") track.enabled = !this.muted;
			const transceiver = this.senders.get(kind);
			if (transceiver && this.pc) {
				try {
					await transceiver.sender.replaceTrack(track);
				} catch (error) {
					track.stop();
					throw error;
				}
				this.local[kind] = track;
				// The person can mute or unmute while the transceiver changes. `setMuted` then changed the old track.
				if (kind === "audio") track.enabled = !this.muted;
				if (kind === "video") this.watchVideo(track);
				old?.stop();
				return;
			}
			this.local[kind] = track;
			if (kind === "video") this.watchVideo(track);
			old?.stop();
			// Without a connection, the next connection sends the track.
			if (!this.pc) return;
			try {
				await this.publish([kind]);
				// The server shows a participant with no microphone as muted. It now has one.
				if (kind === "audio") await callApi.mediaState(this.code, this.token, this.muted);
			} catch (error) {
				this.failedStart(kind, track);
				this.recover(error);
				throw error;
			}
		});
	}

	/** The audio track that the microphone gives now, or null. */
	get audioTrack(): MediaStreamTrack | null {
		return this.local.audio;
	}

	close(): void {
		this.closed = true;
		this.generation++;
		if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
		// The page that leaves the call stops the camera and the microphone. The capture of the screen stops here.
		this.local.screen?.stop();
		this.local.screen = null;
		this.sentScreen = null;
		this.pc?.close();
		this.pc = null;
		this.setStatus("idle");
	}
}

function isFinal(error: unknown): boolean {
	const status = (error as { status?: number } | null)?.status;
	return status === 401 || status === 403 || status === 404;
}

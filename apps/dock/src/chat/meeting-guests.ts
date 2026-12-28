import {
	CHAT_LIMITS,
	type GuestChatMessage,
	type GuestChatPage,
	GuestChatPostRequest,
	type GuestChatPostResponse,
	GuestChatQuery,
	MEET_LIMITS,
	MEET_TOKEN_HEADER,
} from "@asterra/contracts";
import type { Context, Hono } from "hono";
import { assertService, getPrincipals } from "../identity/index.ts";
import {
	acceptMeeting,
	type GuestChatGrant,
	type MeetEnv,
	meetCallBody,
	meetCallCode,
	meetingStub,
	meetTokenHash,
} from "../meet/index.ts";
import { audit, log, newId, OperationError, sha256Hex } from "../platform/index.ts";
import type { ActorRecord, GuestMessageRecord, Refusal } from "./room.ts";

// The in-call messages of a guest of a Meet call. A guest is not a principal, so these are routes, not operations, as
// the join and the media routes of a call are. The guest never holds a credential or a socket of the chat room: each
// request sends the participant token, and the meeting (`MeetingDO.guestChat`) decides from it. The route never trusts
// a room id, a participant id, a name or a time of the browser. The chat module owns these routes, because chat already
// uses the meeting, and the meeting does not use chat code.
//
// - `GET /api/v1/meet/calls/{code}/chat/messages?changed_after=`: the messages from the admission of the guest on.
// - `POST /api/v1/meet/calls/{code}/chat/messages` `{ text, idempotency_key? }`: one message of plain text.

const PATH = "/api/v1/meet/calls/:code/chat/messages";
const NO_STORE = { "cache-control": "no-store" };

/** The name of the chat room of a meeting: `Meeting: <title>`, at most 80 characters, or `Meeting chat`. */
export function meetingRoomName(title: string): string {
	const trimmed = title.trim();
	return trimmed === "" ? "Meeting chat" : [...`Meeting: ${trimmed}`].slice(0, CHAT_LIMITS.nameChars).join("");
}

/**
 * Asks the meeting to give its rule of who can send to a room that was made a moment before. The room was made with
 * the rule that the meeting had at the start of the create. A change of the host during the create came to no room,
 * so the meeting gives its rule again. The room keeps the rule with the highest number. A failure is a log line only:
 * the next open of the room applies the rule too.
 */
export async function syncMeetingSend(env: Env, code: string): Promise<void> {
	try {
		await meetingStub(env, code).syncChatSend();
	} catch (error) {
		log("warn", "chat: the meeting did not give its rule to a new room", {
			error: error instanceof Error ? error.name : "unknown",
		});
	}
}

function roomStub(env: Env, roomId: string) {
	return env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(roomId));
}

function fail(refusal: Refusal): never {
	throw new OperationError(refusal.error.code, refusal.error.message);
}

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

function toGuestMessage(record: GuestMessageRecord): GuestChatMessage {
	return {
		...record,
		created_at: iso(record.created_at),
		edited_at: record.edited_at === null ? null : iso(record.edited_at),
	};
}

/**
 * Creates the chat room of the meeting for the first send of a guest: the host is the owner, and the host and the
 * members in the call are members, as at the first `chat.open_meeting_room`. A guest is never a member. A host that is
 * not in the directory cannot own the room: the send gets `unavailable`.
 */
async function createRoomFor(env: Env, grant: GuestChatGrant, roomId: string, requestId: string): Promise<void> {
	// A principal that left the directory does not stop the room: it is not a member.
	const known = await getPrincipals(env.DIRECTORY, grant.memberIds);
	const toActor = (principal: (typeof known)[number]): ActorRecord => ({
		principal_id: principal.id,
		kind: principal.kind,
		display_name: principal.display_name,
	});
	const host = known.find((principal) => principal.id === grant.hostId);
	if (!host) throw new OperationError("unavailable", "The chat of this meeting has no owner. Ask the host to open it.");
	const made = await roomStub(env, roomId).ensureForMeeting(
		{ roomId, actor: toActor(host) },
		{
			code: grant.code,
			name: meetingRoomName(grant.title),
			members: known.map(toActor),
			send: grant.chatSend,
			hostId: grant.hostId,
			rev: grant.chatSendRev,
			createOnly: true,
		},
	);
	if ("error" in made) fail(made);
	if (!made.created) return;
	// The room shows the host as its owner. This line records that the send of a guest made it.
	audit({
		op: "chat.guest_message.create_room",
		actor: grant.participantId,
		actorKind: "guest",
		credential: "meet_guest",
		target: roomId,
		result: "ok",
		requestId,
	});
	await syncMeetingSend(env, grant.code);
}

async function postAsGuest(c: Context<MeetEnv>): Promise<Response> {
	const code = meetCallCode(c);
	const hash = await meetTokenHash(c.req.header(MEET_TOKEN_HEADER));
	await assertService(c.env.DIRECTORY, "chat");
	const input = await meetCallBody(c, GuestChatPostRequest, MEET_LIMITS.guestMessageBodyBytes);
	const grant = acceptMeeting(await meetingStub(c.env, code).guestChat(hash, newId("rm"), true));
	// A send stores a room id in the meeting when it has none.
	const roomId = grant.roomId as string;
	const room = roomStub(c.env, roomId);
	const post = {
		code: grant.code,
		participantId: grant.participantId,
		displayName: grant.displayName,
		messageId: newId("cmsg"),
		text: input.text,
		idempotency:
			input.idempotency_key === undefined
				? undefined
				: { key: input.idempotency_key, requestHash: await sha256Hex(JSON.stringify(["guest_message", input.text])) },
	};
	let posted = await room.postGuestMessage(post);
	if ("missing" in posted) {
		await createRoomFor(c.env, grant, roomId, c.var.requestId);
		posted = await room.postGuestMessage(post);
	}
	if ("missing" in posted) throw new OperationError("unavailable", "The chat of this meeting did not open. Try again.");
	if ("error" in posted) fail(posted);
	if (!posted.duplicate) {
		// The line has no text of the message.
		audit({
			op: "chat.guest_message.post",
			actor: grant.participantId,
			actorKind: "guest",
			credential: "meet_guest",
			target: `${roomId}:${posted.message.id}`,
			result: "ok",
			requestId: c.var.requestId,
		});
	}
	const out: GuestChatPostResponse = { message: toGuestMessage(posted.message) };
	return c.json(out, posted.duplicate ? 200 : 201, NO_STORE);
}

async function listAsGuest(c: Context<MeetEnv>): Promise<Response> {
	const code = meetCallCode(c);
	const hash = await meetTokenHash(c.req.header(MEET_TOKEN_HEADER));
	await assertService(c.env.DIRECTORY, "chat");
	const query = GuestChatQuery.safeParse(Object.fromEntries(new URL(c.req.url).searchParams));
	if (!query.success) throw new OperationError("invalid", query.error.issues.map((issue) => issue.message).join(" "));
	const grant = acceptMeeting(await meetingStub(c.env, code).guestChat(hash, newId("rm"), false));
	let page = { messages: [] as GuestMessageRecord[], version: 0, hasMore: false };
	if (grant.roomId !== null) {
		const read = await roomStub(c.env, grant.roomId).listForGuest({
			code: grant.code,
			since: grant.since,
			participantId: grant.participantId,
			changedAfter: query.data.changed_after ?? 0,
			limit: MEET_LIMITS.guestMessagePage,
		});
		if ("error" in read) fail(read);
		page = read;
	}
	const out: GuestChatPage = {
		messages: page.messages.map(toGuestMessage),
		version: page.version,
		has_more: page.hasMore,
		can_send: grant.canSend,
	};
	return c.json(out, 200, NO_STORE);
}

/** Mounts the two routes of the in-call messages of a guest. */
export function mountMeetingGuestChat(app: Hono<MeetEnv>): void {
	app.get(PATH, listAsGuest);
	app.post(PATH, postAsGuest);
}

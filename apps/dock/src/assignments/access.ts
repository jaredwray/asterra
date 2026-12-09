import type { Scope } from "@asterra/contracts";
import { checkRoomRead, isLiveThreadRoot, joinedRoomIds, roomCallOf } from "../chat/index.ts";
import {
	type CallContext,
	delegatedMailboxFor,
	isTeamMailboxId,
	type PrincipalRecord,
	teamMailboxFor,
} from "../identity/index.ts";
import { checkMailboxRead, openMailThread } from "../mail/index.ts";
import { OperationError } from "../platform/index.ts";
import type { SourceKey } from "./store.ts";

// The access to the thread of an assignment. The record of an assignment has ids only: the mailbox of a mail
// thread and the room of a chat thread decide each access, by the rules of their own operations. A person reads
// an assignment when the person can read its thread, and changes it when the person can change its thread.

export type AccessMode = "read" | "write";

/** The scopes that a credential must hold for each mode on each kind of thread. */
const SOURCE_SCOPES: Record<SourceKey["kind"], Record<AccessMode, readonly Scope[]>> = {
	mail_thread: { read: ["mail.read"], write: ["mail.read", "mail.modify"] },
	chat_thread: { read: ["chat.read"], write: ["chat.read", "chat.write"] },
};

/** The scope of the product of a thread that an agent must hold to read the thread. */
export function readScopeOf(kind: SourceKey["kind"]): Scope {
	return kind === "mail_thread" ? "mail.read" : "chat.read";
}

/** Throws `forbidden` when the credential does not hold the scopes of the mode on this kind of thread. */
function requireSourceScopes(call: CallContext, kind: SourceKey["kind"], mode: AccessMode): void {
	const missing = SOURCE_SCOPES[kind][mode].filter((scope) => !call.caller.scopes.has(scope));
	if (missing.length > 0) {
		throw new OperationError("forbidden", `This credential does not have ${missing.join(", ")}.`);
	}
}

/**
 * Checks that the caller can read or change the thread, and that the thread exists. Throws `forbidden` or
 * `not_found`, as the operations of the thread do.
 */
export async function checkSourceAccess(call: CallContext, source: SourceKey, mode: AccessMode): Promise<void> {
	requireSourceScopes(call, source.kind, mode);
	if (source.kind === "mail_thread") {
		await openMailThread(
			call,
			source.ownerId,
			source.threadId,
			mode === "read" ? "mail.get_thread" : "mail.modify_threads",
		);
		return;
	}
	// A change needs a membership of the room. The room decides the read: the caller can read the message only as
	// a member, or in a room that is open to the caller.
	if (
		mode === "write" &&
		!(await joinedRoomIds(call.env.DIRECTORY, call.caller.id, [source.ownerId])).has(source.ownerId)
	) {
		throw new OperationError("forbidden", "You are not a member of this room.");
	}
	// The id of a chat thread is its first message. A reply is not a thread.
	if (!(await isLiveThreadRoot(call.env, roomCallOf(call, source.ownerId), source.threadId))) {
		throw new OperationError("not_found", "No thread has that id, or you cannot read it.");
	}
}

/**
 * Checks that the caller can read the threads of a mailbox or a room, and that it exists: the list of the mailbox
 * (`mail.list_threads`) or the messages of the room (`chat.list_messages`). Throws `forbidden` or `not_found`.
 */
export async function checkOwnerAccess(call: CallContext, kind: SourceKey["kind"], ownerId: string): Promise<void> {
	requireSourceScopes(call, kind, "read");
	if (kind === "mail_thread") await checkMailboxRead(call, ownerId);
	else await checkRoomRead(call.env, roomCallOf(call, ownerId));
}

/** True when the caller can read the thread. Each refusal of `checkSourceAccess` gives false. */
export async function canReadSource(call: CallContext, source: SourceKey): Promise<boolean> {
	try {
		await checkSourceAccess(call, source, "read");
		return true;
	} catch (error) {
		if (error instanceof OperationError) return false;
		throw error;
	}
}

/**
 * True when the agent can already read the thread: its own mailbox, a team mailbox with mail.read, a delegate grant
 * with mail.read, or a read of the room (a membership, or a public room that is open to agents). The agent must also hold the read scope of the product. An
 * assignment never gives the agent access.
 */
export async function assigneeCanRead(env: Env, assignee: PrincipalRecord, source: SourceKey): Promise<boolean> {
	if (!assignee.agent_scopes.includes(readScopeOf(source.kind))) return false;
	const db = env.DIRECTORY;
	// The room decides, not the index of the memberships in the directory: the index can be late after a removal.
	if (source.kind === "chat_thread") {
		const roomCall = {
			roomId: source.ownerId,
			actor: { principal_id: assignee.id, kind: assignee.kind, display_name: assignee.display_name },
			callerKind: "agent" as const,
			callerScopes: assignee.agent_scopes.filter((scope) => scope.startsWith("chat.")),
		};
		return isLiveThreadRoot(env, roomCall, source.threadId);
	}
	if (source.ownerId === assignee.id) return true;
	if (isTeamMailboxId(source.ownerId)) {
		try {
			await teamMailboxFor(db, source.ownerId, assignee.id, ["mail.read"]);
			return true;
		} catch (error) {
			if (error instanceof OperationError) return false;
			throw error;
		}
	}
	const grant = await delegatedMailboxFor(db, source.ownerId, assignee.id);
	return grant?.scopes.includes("mail.read") === true;
}

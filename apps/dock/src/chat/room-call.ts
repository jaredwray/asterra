import type { CallContext } from "../identity/index.ts";
import type { ActorRecord, RoomCall } from "./room.ts";

/** The actor of a call: the principal of the caller, as a room record shows it. */
export function actorOf(call: CallContext): ActorRecord {
	const { principal } = call.caller;
	return { principal_id: principal.id, kind: principal.kind, display_name: principal.display_name };
}

/**
 * The caller of a room call: its actor, its kind (a service account is an agent in a room record) and the Chat scopes
 * of its credential. A public room that is open to agents or to service accounts reads the kind and the scopes.
 */
export function roomCallOf(call: CallContext, roomId: string): RoomCall {
	return {
		roomId,
		actor: actorOf(call),
		callerKind: call.caller.kind,
		callerScopes: [...call.caller.scopes].filter((scope) => scope.startsWith("chat.")),
	};
}

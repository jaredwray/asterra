import {
	AGENT_SCOPES,
	callableWithItemGrant,
	holdsOperationScopes,
	operations,
	type PrincipalKind,
	resourceDecidedScopes,
	SERVICE_SCOPES,
} from "@asterra/contracts";
import type { DocumentAuthor } from "./document.ts";

// What a caller can ask the drive about a doc. The socket has the rule of the operations: to read, it needs what
// `docs.get` needs. To change the doc, it needs what `docs.update` needs. The drive then decides about the item.

/** The caller of a socket, as the object keeps it. */
export interface SocketCaller {
	actor: DocumentAuthor;
	kind: PrincipalKind;
	/** The Drive scopes of the credential. */
	scopes: string[];
}

/** The caller for the object of a drive (`SpaceCall` of the drive module). */
export interface DriveCall {
	spaceId: string;
	actor: DocumentAuthor;
	callerKind: PrincipalKind;
	callerScopes: string[];
	grantOnly?: boolean;
}

/** The calls of one caller. Null when the credential does not have the scopes. */
export interface LiveCaller {
	read: DriveCall | null;
	comment: DriveCall | null;
	write: DriveCall | null;
}

/** The Drive scopes of a credential. The others do not matter for a doc. */
export function driveScopes(scopes: Iterable<string>): string[] {
	return [...scopes].filter((scope) => scope.startsWith("drive."));
}

const READ = operations["docs.get"];

/**
 * The rule of a comment: the callers and the ids of `docs.get`, with the scope `drive.comment`. No operation has this
 * rule before the first operation of the comments.
 */
const COMMENT = { ...READ, scopes: ["drive.read", "drive.comment"] as const };

type LiveOperation = typeof READ | typeof COMMENT | (typeof operations)["docs.update"];

/** The calls of a caller for one doc, by the rule of the operations (`invoke`). */
export function liveCaller(caller: SocketCaller, spaceId: string, itemId: string): LiveCaller {
	const { actor, kind, scopes } = caller;
	const input = { space_id: spaceId, item_id: itemId };
	const call = (operation: LiveOperation): DriveCall | null => {
		const held = new Set(scopes);
		if (kind !== "human") {
			const ceiling: readonly string[] = kind === "service" ? SERVICE_SCOPES : AGENT_SCOPES;
			for (const scope of resourceDecidedScopes(operation, input, actor.principal_id)) {
				if (ceiling.includes(scope)) held.add(scope);
			}
		}
		const base = { spaceId, actor, callerKind: kind, callerScopes: scopes };
		if (holdsOperationScopes(operation, held)) return base;
		return callableWithItemGrant(operation, kind) ? { ...base, grantOnly: true } : null;
	};
	return { read: call(READ), comment: call(COMMENT), write: call(operations["docs.update"]) };
}

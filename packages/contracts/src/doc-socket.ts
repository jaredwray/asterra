import { DOC_LIMITS, DocContent } from "./docs.ts";
import { Actor, GENERAL_ROLES } from "./drive.ts";
import { z } from "./zod.ts";

// The contract of the socket of a doc. An editor sends its changes as steps, and gets the changes of the others.
// `sheet-socket.ts` has the frames of the socket of a sheet. The path, the close codes and the limits are the same.

/** The number of the protocol. A change that an older client cannot read gets a new number. */
export const DOC_SOCKET_PROTOCOL = 1;

/** The place where a client continues after its socket closed. */
export interface DocSocketResume {
	/** The `resume_id` of the last `hello`. */
	resumeId: string;
	/** The revision that the client has. */
	revision: number;
	/** The client lost its place in the changes: the server sends the full content, and not the missing batches. */
	full?: boolean;
}

/** The path of the socket of a doc or a sheet. With `resume`, a doc sends the changes that the client does not have. */
export function docSocketPath(spaceId: string, itemId: string, resume?: DocSocketResume): string {
	const path = `/ws/documents/${encodeURIComponent(spaceId)}/${encodeURIComponent(itemId)}`;
	if (!resume) return path;
	return `${path}?resume_id=${encodeURIComponent(resume.resumeId)}&revision=${resume.revision}${resume.full ? "&full=1" : ""}`;
}

/** The codes with which the server closes the socket of a doc or a sheet. Each other code is a failure: try again later. */
export const DOC_SOCKET_CLOSE = {
	/** Open a new socket now. The server must check the credential again, or the doc moved to a different drive. */
	reconnect: 4001,
	/** The same client opened a new socket, or the principal opened too many. Do not open a new socket for this one. */
	replaced: 4002,
	/** The credential stopped, or the principal has no access to the doc now. */
	ended: 4003,
	/** A restore from a backup replaced the content. The changes of a client of a doc are not for this content. */
	restored: 1012,
} as const;

export const DOC_SOCKET_LIMITS = {
	/** The time between two batches of one client. A client has one batch on its way at most. */
	batchIntervalMs: 250,
	/** The batches that a client can send with no wait, for example after a new connection. */
	batchBurst: 20,
	/** The steps of one batch. */
	batchSteps: 2000,
	/** The characters of one frame. The JSON of steps is a little larger than the content in them. */
	frameChars: DOC_LIMITS.contentBytes + 256 * 1024,
	/** The time between two cursors of one client. */
	cursorIntervalMs: 500,
	/** The open sockets of one principal to one doc. A new one closes the oldest one. */
	socketsPerPrincipal: 10,
	/** The open sockets of one doc. Over it, the web app saves with `docs.update`. */
	sockets: 200,
	/** The time after the last open in which a client can continue with its resume id. */
	resumeHours: 24,
} as const;

const Revision = z.number().int().min(0);
/** The JSON of one ProseMirror step. The server and the client read it with the schema of the doc. */
const StepJson = z.record(z.string(), z.unknown());

/** One person or agent that has the doc open, for each socket. */
export const DocSocketEditor = Actor.extend({
	client_id: z.string(),
	/** What the client can do with the doc now. */
	role: z.enum(GENERAL_ROLES),
});
export type DocSocketEditor = z.infer<typeof DocSocketEditor>;

/** A batch of steps in the order of the doc. The revision after it is `base_revision` and the count of the steps. */
export const DocSocketBatch = z.object({
	base_revision: Revision,
	steps: z.array(StepJson),
	/** The client that sent the batch, or null for a change that came through an operation. */
	client_id: z.string().nullable(),
	author: Actor,
});
export type DocSocketBatch = z.infer<typeof DocSocketBatch>;

/** The place of the selection of a client in the doc at `revision`. */
const Cursor = z.object({ revision: Revision, anchor: z.number().int().min(0), head: z.number().int().min(0) });

/**
 * A frame from a client.
 *
 * - `steps` is a batch on the doc at `base_revision`. The answer is `ack` or `refused`. The client then sends the next.
 * - `cursor` tells the others where the selection is. It has no answer.
 */
export const DocSocketRequest = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("steps"),
		client_id: z.string().max(64),
		base_revision: Revision,
		steps: z.array(StepJson).min(1).max(DOC_SOCKET_LIMITS.batchSteps),
	}),
	Cursor.extend({ type: z.literal("cursor") }).strict(),
]);
export type DocSocketRequest = z.infer<typeof DocSocketRequest>;

/** Why the server did not take a batch. */
export const DOC_SOCKET_REFUSALS = [
	/** The doc moves to a different drive. Send the batch again after `resume` or in a new socket. */
	"moving",
	/** Too many batches in a short time. Send the batch again after a second. */
	"rate_limited",
	/** The client cannot change the doc. */
	"forbidden",
	/** The batch is not a change of the doc at that revision, or the doc after it is not valid. */
	"invalid",
	/** The frame or the doc after the batch is over the limit. */
	"payload_too_large",
] as const;
export type DocSocketRefusal = (typeof DOC_SOCKET_REFUSALS)[number];

/** The frames that the server sends to the client of a doc and to the client of a sheet. */
export const REFUSED_FRAME = z.object({
	type: z.literal("refused"),
	code: z.enum(DOC_SOCKET_REFUSALS),
	message: z.string(),
});
export const RESUME_FRAME = z.object({ type: z.literal("resume") });
export const MOVED_FRAME = z.object({ type: z.literal("moved"), space_id: z.string() });
export const ROLE_FRAME = z.object({ type: z.literal("role"), role: DocSocketEditor.shape.role });
export const COMMENTS_FRAME = z.object({ type: z.literal("comments") });
export const EDITORS_FRAME = z.object({ type: z.literal("editors"), editors: z.array(DocSocketEditor) });

/**
 * A frame from the server.
 *
 * - `hello` is the first frame. It has the content of the doc at `revision`, or the batches after the revision of the
 *   resume. A client that finds its own `client_id` in these batches must not send that batch again. With `restored`, a
 *   restore from a backup replaced the doc after the revision of the resume: the changes of the client are not for it.
 * - `steps` is a batch of a different client or of an operation.
 * - `ack` tells that the doc has the batch of the client, as `steps` steps. The count is lower than the count that the
 *   client sent when the text around a step was deleted.
 * - `refused` tells that the doc did not take the batch.
 * - `resume` tells that a move to a different drive stopped. The client sends its batch again.
 * - `moved` has the new drive of the doc. The client opens a new socket there, with the same resume id.
 * - `role` tells that the client got a different role.
 * - `editors` is the list of those who have the doc open.
 * - `cursor` is the selection of a different client in the doc at `revision`.
 * - `comments` tells that a thread changed. The client reads the threads with `comments.list`. A viewer gets no such frame.
 */
export const DocSocketEvent = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("hello"),
		protocol: z.number().int(),
		revision: Revision,
		role: DocSocketEditor.shape.role,
		client_id: z.string(),
		resume_id: z.string(),
		content: DocContent.nullable(),
		batches: z.array(DocSocketBatch).nullable(),
		restored: z.boolean(),
	}),
	DocSocketBatch.extend({ type: z.literal("steps") }),
	z.object({ type: z.literal("ack"), base_revision: Revision, steps: z.number().int().min(0) }),
	REFUSED_FRAME,
	RESUME_FRAME,
	MOVED_FRAME,
	ROLE_FRAME,
	EDITORS_FRAME,
	Cursor.extend({ type: z.literal("cursor"), client_id: z.string() }),
	COMMENTS_FRAME,
]);
export type DocSocketEvent = z.infer<typeof DocSocketEvent>;

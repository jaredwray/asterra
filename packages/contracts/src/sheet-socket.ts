import {
	COMMENTS_FRAME,
	DocSocketEditor,
	EDITORS_FRAME,
	MOVED_FRAME,
	REFUSED_FRAME,
	RESUME_FRAME,
	ROLE_FRAME,
} from "./doc-socket.ts";
import { CellRef, TabId } from "./sheets.ts";
import { z } from "./zod.ts";

// The contract of the socket of a sheet. The path, the close codes and the limits are those of the socket of a doc
// (`doc-socket.ts`). A sheet changes through the operations only: its socket tells when to read it again.

/** The number of the protocol. A change that an older client cannot read gets a new number. */
export const SHEET_SOCKET_PROTOCOL = 1;

const Revision = z.number().int().min(0);
const Cursor = z.object({ type: z.literal("cursor"), tab_id: TabId, cell: CellRef });

/** A frame from a client. `cursor` tells the others which cell is selected. It has no answer. */
export const SheetSocketRequest = Cursor.strict();
export type SheetSocketRequest = z.infer<typeof SheetSocketRequest>;

/**
 * A frame from the server.
 *
 * - `hello` is the first frame, with the revision of the sheet. After a lost connection, the client opens the socket
 *   with `resume_id`. It keeps its `client_id`, and the server closes the lost socket.
 * - `revision` tells that the sheet has a new revision. The client reads the tab that it shows with `sheets.get`.
 * - `cursor` is the selected cell of a different client.
 * - `comments` tells that a thread changed. The client reads the threads with `comments.list`. A viewer gets no such frame.
 * - `refused`, `resume`, `moved`, `role` and `editors` are the frames of the socket of a doc. `refused` is the answer to
 *   a frame that the server does not know. A client of a sheet has nothing to do for it, or for `resume`.
 */
export const SheetSocketEvent = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("hello"),
		protocol: z.number().int(),
		revision: Revision,
		role: DocSocketEditor.shape.role,
		client_id: z.string(),
		resume_id: z.string(),
	}),
	z.object({ type: z.literal("revision"), revision: Revision }),
	Cursor.extend({ client_id: z.string() }),
	COMMENTS_FRAME,
	REFUSED_FRAME,
	RESUME_FRAME,
	MOVED_FRAME,
	ROLE_FRAME,
	EDITORS_FRAME,
]);
export type SheetSocketEvent = z.infer<typeof SheetSocketEvent>;

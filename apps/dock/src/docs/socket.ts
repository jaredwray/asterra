import { isErrorCode, operations } from "@asterra/contracts";
import type { Hono } from "hono";
import { z } from "zod";
import { unauthenticatedResponse } from "../api/index.ts";
import { DOC_SOCKET_HEADER, type DocSocketOpen, documentStub, driveScopes, liveCaller } from "../collab/index.ts";
import { accept, openSpace } from "../drive/index.ts";
import {
	type AuthContext,
	authenticate,
	type CallContext,
	credentialRef,
	isSameOrigin,
	recordSocketOpen,
	refusedOutcome,
} from "../identity/index.ts";
import { CALLER_NAMES, log, OperationError, type RequestIdVariables, requireService } from "../platform/index.ts";

type SocketEnv = { Bindings: Env; Variables: RequestIdVariables };

/** The path of the socket of a doc or a sheet in the Worker. `docSocketPath` of the contracts makes the same path for a client. */
const SOCKET_ROUTE = "/ws/documents/:space_id/:item_id";

/**
 * The socket carries what `docs.get` returns, so a credential gets a socket only when it can call that operation. For a
 * sheet, `sheets.get` has the same rule.
 */
const READ_OPERATION = operations["docs.get"];

const Resume = z.object({
	resume_id: z.string().min(1).max(64),
	revision: z
		.string()
		.regex(/^\d{1,15}$/)
		.transform(Number),
	full: z.literal("1").optional(),
});

/** Asks the drive for the doc or the sheet, and its object for a socket. A refusal is an `OperationError`. */
async function openDocSocket(call: CallContext, spaceId: string, itemId: string, query: URLSearchParams) {
	const { caller } = call;
	if (!READ_OPERATION.callers.includes(caller.kind)) {
		throw new OperationError("forbidden", `${CALLER_NAMES[caller.kind]} cannot open the socket of a document.`);
	}
	requireService(caller.services, "drive");
	const { principal } = caller;
	const socketCaller = {
		actor: { principal_id: principal.id, kind: principal.kind, display_name: principal.display_name },
		kind: caller.kind,
		scopes: driveScopes(caller.scopes),
	};
	const { read } = liveCaller(socketCaller, spaceId, itemId);
	if (!read) {
		throw new OperationError(
			"forbidden",
			`The credential does not have the scope ${READ_OPERATION.scopes.join(", ")}.`,
		);
	}
	const opened = await openSpace({ ...call, grantOnly: read.grantOnly === true }, spaceId);
	const { kind } = accept(await opened.space.checkItem(opened.ctx, itemId, "viewer", ["doc", "sheet"]));
	const resume = Resume.safeParse(Object.fromEntries(query));
	const open: DocSocketOpen = {
		kind: kind === "sheet" ? "sheet" : "doc",
		spaceId,
		itemId,
		caller: socketCaller,
		credential: credentialRef(caller),
		requestId: call.requestId,
		resume: resume.success
			? { id: resume.data.resume_id, revision: resume.data.revision, full: resume.data.full !== undefined }
			: null,
	};
	const response = await documentStub(call.env, itemId).fetch("https://document.internal/socket", {
		headers: { upgrade: "websocket", [DOC_SOCKET_HEADER]: encodeURIComponent(JSON.stringify(open)) },
	});
	if (response.status === 101 && response.webSocket) return response;
	const refusal = (await response.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
	const code = refusal?.error?.code;
	if (isErrorCode(code)) throw new OperationError(code, refusal?.error?.message ?? "The document refused the socket.");
	throw new Error(`The document refused the socket with status ${response.status}.`);
}

/**
 * Mounts the socket of a doc or a sheet: `GET /ws/documents/{space_id}/{item_id}` with a WebSocket upgrade.
 *
 * The Worker authenticates the caller as REST does: a bearer token, or the session cookie. A browser sends the cookie
 * on each WebSocket request, also from a different site, so a session must come with the `Origin` of this host. The
 * drive of the doc then decides what the caller can do. A public doc has no socket for a reader without a sign-in.
 */
export function mountDocSocket(app: Hono<SocketEnv>): void {
	app.get(SOCKET_ROUTE, async (c) => {
		const request = c.req.raw;
		if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
			throw new OperationError("invalid", "This path accepts a WebSocket upgrade only.");
		}
		const waitUntil = (promise: Promise<unknown>) => c.executionCtx.waitUntil(promise);
		const { requestId } = c.var;
		const url = new URL(request.url);
		const caller: AuthContext | null = await authenticate(request, c.env, waitUntil, {
			allowSession: true,
			trace: { requestId, surface: "rest" },
		});
		if (!caller) return unauthenticatedResponse(requestId, url.pathname);
		const { space_id: spaceId, item_id: itemId } = c.req.param();
		const ids = READ_OPERATION.input.safeParse({ space_id: spaceId, item_id: itemId });
		const record = (outcome?: ReturnType<typeof refusedOutcome>) =>
			recordSocketOpen(
				caller,
				c.env,
				waitUntil,
				requestId,
				"documents.open_socket",
				ids.success ? { space_id: spaceId, item_id: itemId } : {},
				...(outcome ? [outcome] : []),
			);
		try {
			if (caller.credential === "session" && !isSameOrigin(request)) {
				throw new OperationError("forbidden", "A socket with the session cookie must come from this origin.");
			}
			// An id that is not the id of an item names no document. No object wakes for it.
			if (!ids.success) throw new OperationError("not_found", "No item has that id, or you have no access to it.");
			const call: CallContext = { caller, env: c.env, waitUntil, requestId, origin: url.origin };
			const response = await openDocSocket(call, spaceId, itemId, url.searchParams);
			// A service account gets one entry in its activity log for each socket that it opens, also for a refused one.
			record();
			log("info", "document socket opened", {
				principalId: caller.id,
				credential: caller.credential,
				itemId,
				requestId,
			});
			return response;
		} catch (error) {
			record(refusedOutcome(error));
			throw error;
		}
	});
}

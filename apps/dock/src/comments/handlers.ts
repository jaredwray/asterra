import {
	COMMENT_LIMITS,
	type DocContent,
	docToMarkdown,
	mentionDirectory,
	mentionKeys,
	type OperationName,
	SHEET_LIMITS,
	textParts,
} from "@asterra/contracts";
import { type CommentMention, type CommentTarget, type DocumentKind, documentStub } from "../collab/index.ts";
import {
	accept,
	acceptSuggestion,
	actorOf,
	auditOk,
	idempotencyOf,
	isSharedDriveId,
	type OpenSpace,
	openSpace,
} from "../drive/index.ts";
import {
	assertAcceptsSuggestions,
	assertFullCredential,
	type CallContext,
	isAdmin,
	mentionCandidates,
	type PrincipalRecord,
	readCommentSettings,
	updateCommentSettings,
} from "../identity/index.ts";
import { audit, type HandlerMap, OperationError } from "../platform/index.ts";
import { isGridCell } from "../sheets/index.ts";

type CommentsOperation = Extract<OperationName, `comments.${string}`>;

interface DocumentInput {
	space_id?: string | undefined;
	item_id: string;
}

/** The kinds of items that have threads. Only a doc has suggestions. */
const COMMENTED: DocumentKind[] = ["doc", "sheet"];

/**
 * The drive of a doc or a sheet, after the check that the caller can read its threads. It is also the check for each
 * change.
 */
async function openDocument(
	call: CallContext,
	input: DocumentInput,
	need: "commenter" | "editor" = "commenter",
	kinds: DocumentKind[] = COMMENTED,
) {
	const opened = await openSpace(call, input.space_id);
	const item = accept(await opened.space.checkItem(opened.ctx, input.item_id, need, kinds));
	const kind: DocumentKind = item.kind === "sheet" ? "sheet" : "doc";
	return { opened, role: item.role, kind, document: documentStub(call.env, input.item_id) };
}

function toActor(principal: PrincipalRecord) {
	return {
		principal_id: principal.id,
		kind: principal.kind === "human" ? ("human" as const) : ("agent" as const),
		display_name: principal.display_name,
	};
}

/**
 * The principals that a text mentions, and who of them and of `others` can read the threads. Only these get a
 * notification. The object of the document does not know the directory or the access, so it gets the result.
 */
async function peopleOf(
	call: CallContext,
	opened: OpenSpace,
	itemId: string,
	text: string,
	others: readonly string[],
): Promise<{ mentions: CommentMention[]; readers: string[]; withoutAccess: ReturnType<typeof toActor>[] }> {
	const keys = mentionKeys(text);
	const known = keys.length + others.length > 0 ? await mentionCandidates(call.env.DIRECTORY, keys, others) : [];
	const labels = new Map<string, CommentMention>();
	for (const part of textParts(text, mentionDirectory(known))) {
		// A group word is plain text here: a document has no members.
		if (part.person) labels.set(part.text, { principal_id: part.person.id, label: part.text.slice(1) });
	}
	const mentions = [...labels.values()];
	const mentioned = new Set(mentions.map((mention) => mention.principal_id));
	if (mentioned.size > COMMENT_LIMITS.mentions) {
		throw new OperationError("invalid", `A comment can mention at most ${COMMENT_LIMITS.mentions} people and agents.`);
	}
	const people = known.filter(
		(person) => (mentioned.has(person.id) || others.includes(person.id)) && person.id !== call.caller.id,
	);
	const active = people.filter((person) => person.archived_at === null).map(({ id, kind }) => ({ id, kind }));
	const readers: string[] = active.length > 0 ? await opened.space.commentReaders(opened.spaceId, itemId, active) : [];
	const withoutAccess = people.filter((person) => mentioned.has(person.id) && !readers.includes(person.id));
	return { mentions, readers, withoutAccess: withoutAccess.map(toActor) };
}

/** Adds a comment to a thread, or starts a thread with it. */
async function add(
	call: CallContext,
	operation: "comments.create" | "comments.reply",
	input: DocumentInput & { text?: string | undefined; idempotency_key?: string | undefined },
	target: CommentTarget,
) {
	const { opened, kind, document } = await openDocument(call, input);
	const { text = "" } = input;
	// A reply tells those who wrote in the thread. A new thread tells the owner of a personal drive.
	const others =
		"threadId" in target
			? await document.threadPeople(target.threadId)
			: isSharedDriveId(opened.spaceId)
				? []
				: [opened.spaceId];
	const { mentions, readers, withoutAccess } = await peopleOf(call, opened, input.item_id, text, others);
	const result = accept(
		await document.addComment({
			kind,
			target,
			author: actorOf(call),
			text,
			mentions,
			readers,
			spaceId: opened.spaceId,
			itemId: input.item_id,
			request: (await idempotencyOf(call, operation, input)) ?? null,
		}),
	);
	if (result.changed) auditOk(call, opened, operation, targetOf(input, result.thread.id, result.commentId));
	return {
		thread: result.thread,
		comment_id: result.commentId,
		revision: result.revision,
		without_access: withoutAccess,
	};
}

/** Those who wrote in a thread and can read it. They get a notification of its end. */
async function threadReaders(call: CallContext, opened: OpenSpace, input: DocumentInput & { thread_id: string }) {
	const people = await documentStub(call.env, input.item_id).threadPeople(input.thread_id);
	return (await peopleOf(call, opened, input.item_id, "", people)).readers;
}

/** The target of an audit line: the ids of the document, the thread and the comment. The line has no text. */
function targetOf(input: DocumentInput, ...ids: (string | undefined)[]): string {
	return [input.item_id, ...ids.filter((id) => id !== undefined)].join("/");
}

export const commentsHandlers: Pick<HandlerMap<CallContext>, CommentsOperation> = {
	async "comments.list"(call, input) {
		const { kind, document } = await openDocument(call, input);
		const { revision, threads } = await document.threads(kind, { state: input.state, threadId: input.thread_id });
		if (input.thread_id !== undefined && input.state === undefined && threads.length === 0) {
			throw new OperationError("not_found", "The document has no thread with that id.");
		}
		return { revision, threads };
	},

	async "comments.create"(call, input) {
		const { find, range, cell, tab_id: tabId, base_revision: baseRevision } = input;
		if (cell !== undefined) {
			const other = [find, range, input.replace, baseRevision].some((field) => field !== undefined);
			if (other) {
				throw new OperationError(
					"invalid",
					"cell is for a sheet. find, range, replace and base_revision are for a doc.",
				);
			}
			if (!isGridCell(cell)) {
				throw new OperationError("invalid", `${cell} is outside the grid. The last cell is AZ${SHEET_LIMITS.rows}.`);
			}
		}
		if (find !== undefined && range !== undefined) {
			throw new OperationError("invalid", "Set find or range, not the two of them.");
		}
		if (range && baseRevision === undefined) {
			throw new OperationError("invalid", "range needs base_revision: the positions are for one revision.");
		}
		if (range && range.from >= range.to) throw new OperationError("invalid", "range.from must be lower than range.to.");
		return add(call, "comments.create", input, {
			place: cell !== undefined ? { cell, tabId: tabId ?? null } : find !== undefined ? { find } : (range ?? null),
			replace: input.replace ?? null,
			baseRevision: baseRevision ?? null,
			limited: call.caller.kind !== "human",
		});
	},

	async "comments.reply"(call, input) {
		return add(call, "comments.reply", input, { threadId: input.thread_id });
	},

	async "comments.update"(call, input) {
		const { opened, kind, document } = await openDocument(call, input);
		const { mentions, readers, withoutAccess } = await peopleOf(call, opened, input.item_id, input.text, []);
		const result = accept(
			await document.editComment({
				kind,
				threadId: input.thread_id,
				commentId: input.comment_id,
				author: actorOf(call),
				text: input.text,
				mentions,
				readers,
				spaceId: opened.spaceId,
				itemId: input.item_id,
			}),
		);
		if (result.changed) {
			auditOk(call, opened, "comments.update", targetOf(input, input.thread_id, input.comment_id));
		}
		return {
			thread: result.thread,
			comment_id: result.commentId,
			revision: result.revision,
			without_access: withoutAccess,
		};
	},

	async "comments.delete"(call, input) {
		const { opened, role, kind, document } = await openDocument(call, input);
		const { threadDeleted } = accept(
			await document.deleteComments({
				kind,
				threadId: input.thread_id,
				commentId: input.comment_id ?? null,
				principalId: call.caller.id,
				all: role === "owner" || role === "manager",
			}),
		);
		auditOk(call, opened, "comments.delete", targetOf(input, input.thread_id, input.comment_id));
		return { thread_deleted: threadDeleted };
	},

	async "comments.set_state"(call, input) {
		const { opened, kind, document } = await openDocument(call, input);
		const result = accept(
			await document.setThreadState(kind, input.thread_id, input.state, actorOf(call), call.caller.kind !== "human"),
		);
		if (result.changed) auditOk(call, opened, "comments.set_state", targetOf(input, input.thread_id));
		return { thread: result.thread, revision: result.revision };
	},

	async "comments.accept"(call, input) {
		// The object of the drive refuses an agent in a public doc.
		const { opened } = await openDocument(call, input, "editor", ["doc"]);
		if (call.caller.kind !== "human") await assertAcceptsSuggestions(call.env.DIRECTORY, call.caller.id);
		const { block, ...result } = await acceptSuggestion(call, opened, input.item_id, {
			threadId: input.thread_id,
			readers: await threadReaders(call, opened, input),
			dryRun: input.dry_run,
			request: (await idempotencyOf(call, "comments.accept", input)) ?? null,
		});
		if (result.changed && !input.dry_run) {
			auditOk(call, opened, "comments.accept", targetOf(input, input.thread_id));
		}
		return {
			thread: result.thread,
			revision: result.revision,
			dry_run: input.dry_run,
			block: block && { index: block.index, markdown: docToMarkdown(JSON.parse(block.content) as DocContent) },
		};
	},

	async "comments.reject"(call, input) {
		const { opened, role, document } = await openDocument(call, input, "commenter", ["doc"]);
		const result = accept(
			await document.rejectSuggestion({
				threadId: input.thread_id,
				author: actorOf(call),
				readers: await threadReaders(call, opened, input),
				spaceId: opened.spaceId,
				itemId: input.item_id,
				editor: role !== "commenter",
			}),
		);
		if (result.changed) auditOk(call, opened, "comments.reject", targetOf(input, input.thread_id));
		return { thread: result.thread, revision: result.revision };
	},

	async "comments.get_settings"(call) {
		return readCommentSettings(call.env.DIRECTORY);
	},

	async "comments.update_settings"(call, input) {
		if (!isAdmin(call.caller)) {
			throw new OperationError(
				"forbidden",
				"Only owners and admins can change the setting of suggestions of the organization.",
			);
		}
		// The setting gives agents a right in each doc that they can edit, so the change needs the credential of a sign-in.
		assertFullCredential(call.caller);
		const settings = await updateCommentSettings(call.env.DIRECTORY, input, Date.now());
		audit({
			op: "comments.update_settings",
			actor: call.caller.id,
			actorKind: call.caller.kind,
			credential: call.caller.credential,
			target: "agents_accept",
			code: settings.agents_accept ? "on" : "off",
			result: "ok",
			requestId: call.requestId,
		});
		return settings;
	},
};

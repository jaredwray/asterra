import { COMMENT_LIMITS, mentionDirectory, mentionKeys, type OperationName, textParts } from "@asterra/contracts";
import { type CommentMention, type CommentTarget, documentStub } from "../collab/index.ts";
import { accept, actorOf, auditOk, idempotencyOf, isSharedDriveId, type OpenSpace, openSpace } from "../drive/index.ts";
import { type CallContext, mentionCandidates, type PrincipalRecord } from "../identity/index.ts";
import { type HandlerMap, OperationError } from "../platform/index.ts";

type CommentsOperation = Extract<OperationName, `comments.${string}`>;

interface DocInput {
	space_id?: string | undefined;
	item_id: string;
}

/** The drive of a doc, after the check that the caller can read its threads. It is also the check for each change. */
async function openDoc(call: CallContext, input: DocInput) {
	const opened = await openSpace(call, input.space_id);
	const { role } = accept(await opened.space.checkItem(opened.ctx, input.item_id, "commenter", ["doc"]));
	return { opened, role, doc: documentStub(call.env, input.item_id) };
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
 * notification. The object of the doc does not know the directory or the access, so it gets the result.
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
		// A group word is plain text here: a doc has no members.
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
	input: DocInput & { text: string; idempotency_key?: string | undefined },
	target: CommentTarget,
) {
	const { opened, doc } = await openDoc(call, input);
	// A reply tells those who wrote in the thread. A new thread tells the owner of a personal drive.
	const others =
		"threadId" in target
			? await doc.threadPeople(target.threadId)
			: isSharedDriveId(opened.spaceId)
				? []
				: [opened.spaceId];
	const { mentions, readers, withoutAccess } = await peopleOf(call, opened, input.item_id, input.text, others);
	const result = accept(
		await doc.addComment({
			target,
			author: actorOf(call),
			text: input.text,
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

/** The target of an audit line: the ids of the doc, the thread and the comment. The line has no text. */
function targetOf(input: DocInput, ...ids: (string | undefined)[]): string {
	return [input.item_id, ...ids.filter((id) => id !== undefined)].join("/");
}

export const commentsHandlers: Pick<HandlerMap<CallContext>, CommentsOperation> = {
	async "comments.list"(call, input) {
		const { doc } = await openDoc(call, input);
		const { revision, threads } = await doc.threads({ state: input.state, threadId: input.thread_id });
		if (input.thread_id !== undefined && input.state === undefined && threads.length === 0) {
			throw new OperationError("not_found", "The doc has no thread with that id.");
		}
		return { revision, threads };
	},

	async "comments.create"(call, input) {
		const { find, range, base_revision: baseRevision } = input;
		if (find !== undefined && range !== undefined) {
			throw new OperationError("invalid", "Set find or range, not the two of them.");
		}
		if (range && baseRevision === undefined) {
			throw new OperationError("invalid", "range needs base_revision: the positions are for one revision.");
		}
		if (range && range.from >= range.to) throw new OperationError("invalid", "range.from must be lower than range.to.");
		return add(call, "comments.create", input, {
			place: find === undefined ? (range ?? null) : { find },
			baseRevision: baseRevision ?? null,
			limited: call.caller.kind !== "human",
		});
	},

	async "comments.reply"(call, input) {
		return add(call, "comments.reply", input, { threadId: input.thread_id });
	},

	async "comments.update"(call, input) {
		const { opened, doc } = await openDoc(call, input);
		const { mentions, readers, withoutAccess } = await peopleOf(call, opened, input.item_id, input.text, []);
		const result = accept(
			await doc.editComment({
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
		const { opened, role, doc } = await openDoc(call, input);
		const { threadDeleted } = accept(
			await doc.deleteComments({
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
		const { opened, doc } = await openDoc(call, input);
		const result = accept(
			await doc.setThreadState(input.thread_id, input.state, actorOf(call), call.caller.kind !== "human"),
		);
		if (result.changed) auditOk(call, opened, "comments.set_state", targetOf(input, input.thread_id));
		return { thread: result.thread, revision: result.revision };
	},
};

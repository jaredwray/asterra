import type { DraftHold } from "@asterra/contracts";
import { getPrincipal, type PrincipalRecord } from "../../identity/index.ts";
import { log } from "../../platform/index.ts";
import { approversOf } from "./directory.ts";

// The item of a pending draft in the notifications feed of each person who can decide it
// (apps/dock/src/notifications). The handlers add it at the hold. The decision, the cancel and the expiry remove it.

export function principalStub(env: Pick<Env, "PRINCIPAL">, principalId: string) {
	return env.PRINCIPAL.get(env.PRINCIPAL.idFromName(principalId));
}

/** The id of the item of a draft. Each person who can decide the draft has one item with this id. */
export function approvalActivityId(draftId: string): string {
	return `mail_approval:${draftId}`;
}

/**
 * Removes the item of a draft from the feed of the people who can decide it now. `agent` is the sender of the
 * draft, or its id. A failure only writes a warning: the feed drops the item at its next read, because the draft
 * does not wait.
 */
export async function forgetApproval(
	env: Pick<Env, "DIRECTORY" | "PRINCIPAL">,
	agent: PrincipalRecord | string | null,
	draft: { id: string; mailboxId: string; heldBy: DraftHold },
): Promise<void> {
	try {
		const record = typeof agent === "string" ? await getPrincipal(env.DIRECTORY, agent) : agent;
		if (!record) return;
		const approvers = await approversOf(env.DIRECTORY, record, draft.mailboxId, draft.heldBy);
		await Promise.all(
			approvers.map((approver) =>
				principalStub(env, approver.principal_id).deleteChatActivities([approvalActivityId(draft.id)]),
			),
		);
	} catch (error) {
		log("warn", "mail: the notification of a pending draft stays until the next read of the feed", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

import type { DraftApprover, DraftStatus } from "@asterra/contracts";
import { getPrincipal } from "../../identity/index.ts";
import { mailboxStub } from "../delivery.ts";
import { approversOf } from "./directory.ts";

// The state of one pending draft as its mailbox has it now, for a module that links a draft and must show what
// became of it (the assignments of threads). It reads the mailbox object, not the index in the directory: the
// index comes from the outbox of the mailbox, so it can be a moment behind.

export interface DraftState {
	status: DraftStatus;
	/** The sender of the draft. */
	senderId: string;
	decidedBy: DraftApprover | null;
	/** The id of the sent message, after an approval. */
	messageId: string | null;
	/** The delivery of the sent message to its recipients, or null before the send. */
	delivery: { queued: number; sent: number; failed: number } | null;
	/** The people who can decide the draft now. Empty when the draft does not wait. */
	approvers: DraftApprover[];
}

/** The state of a draft, or null when the mailbox does not have it. */
export async function draftState(
	env: Pick<Env, "MAILBOX" | "DIRECTORY">,
	mailboxId: string,
	draftId: string,
): Promise<DraftState | null> {
	const box = mailboxStub(env, mailboxId);
	const detail = await box.getDraftDetail(draftId);
	if (!detail) return null;
	const { draft } = detail;
	// A draft after its time waits for nobody, also when the alarm of the mailbox is late. The alarm ends it as
	// rejected (`expireDraft`), so it shows as rejected now.
	const status: DraftStatus = draft.status === "pending" && draft.expiresAt <= Date.now() ? "rejected" : draft.status;
	let approvers: DraftApprover[] = [];
	if (status === "pending") {
		const sender = await getPrincipal(env.DIRECTORY, draft.agent.principal_id);
		if (sender) approvers = await approversOf(env.DIRECTORY, sender, mailboxId, draft.heldBy);
	}
	return {
		status,
		senderId: draft.agent.principal_id,
		decidedBy: draft.decidedBy,
		messageId: draft.messageId,
		delivery: draft.messageId === null ? null : await box.deliveryCounts(draft.messageId),
		approvers,
	};
}

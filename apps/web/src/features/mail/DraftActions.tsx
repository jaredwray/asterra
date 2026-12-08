import type { PendingDraft } from "@asterra/contracts";
import { useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { Link } from "../../lib/router.tsx";
import { useToast } from "../../lib/toast.tsx";
import { approvalsPath } from "../../routes.ts";
import { approvedText, decisionLabel, draftIsGone, rejectedText } from "./approvals.ts";

/** How a draft stopped its wait: the person approved it, the person rejected it, or it has a decision already. */
export type DraftOutcome = "approved" | "rejected" | "gone";

/**
 * The **Approve** button and the **Reject** button of one pending draft, and the link to its review. One click
 * decides (`mail.approve_draft`, `mail.reject_draft`). The approvals view of Mail and Activity
 * use it. A toast tells the result. When the draft has a decision already, a toast shows the message of the
 * server, and the row goes away.
 */
export function DraftActions({
	draft,
	review = true,
	onGone,
}: {
	draft: PendingDraft;
	/** False where the review of the draft shows already. */
	review?: boolean;
	onGone: (outcome: DraftOutcome) => void;
}) {
	const toast = useToast();
	const [busy, setBusy] = useState<"approve" | "reject" | null>(null);

	async function decide(decision: "approve" | "reject") {
		setBusy(decision);
		try {
			if (decision === "approve") {
				const result = await api.call("mail.approve_draft", { draft_id: draft.id });
				toast({ message: approvedText(draft, result.allowlist_added, result.approved_recipients_added) });
			} else {
				await api.call("mail.reject_draft", { draft_id: draft.id });
				toast({ message: rejectedText(draft) });
			}
			onGone(decision === "approve" ? "approved" : "rejected");
		} catch (caught) {
			toast({ message: errorMessage(caught), tone: "error" });
			if (draftIsGone(caught)) onGone("gone");
		} finally {
			setBusy(null);
		}
	}

	return (
		<div className="member-request-actions">
			<button
				type="button"
				className="button button-small button-primary"
				aria-label={decisionLabel("Approve", draft)}
				disabled={busy !== null}
				onClick={() => void decide("approve")}
			>
				{busy === "approve" ? "Sending…" : "Approve"}
			</button>
			<button
				type="button"
				className="button button-small"
				aria-label={decisionLabel("Reject", draft)}
				disabled={busy !== null}
				onClick={() => void decide("reject")}
			>
				{busy === "reject" ? "Rejecting…" : "Reject"}
			</button>
			{review && (
				<Link to={approvalsPath({ draftId: draft.id })} className="button button-small">
					Review and edit
				</Link>
			)}
		</div>
	);
}

import { ASSIGNMENT_LIMITS, type Assignment, type AssignmentSourceInput } from "@asterra/contracts";
import { type FormEvent, useId, useMemo, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { Dialog } from "../../lib/Dialog.tsx";
import { Select } from "../../lib/Select.tsx";
import { principalOption, usePrincipals } from "../../lib/usePrincipals.ts";

interface AssignDialogProps {
	source: AssignmentSourceInput;
	onClose: () => void;
	/** Called with the assignment of the thread: the new one, or the open one that a different person made. */
	onAssigned: (assignment: Assignment) => void;
}

/**
 * The dialog of "Assign to agent": the person picks an agent and writes what the agent must do. The server
 * refuses an agent that cannot read the thread, and its answer names the access that the agent needs.
 */
export function AssignDialog({ source, onClose, onAssigned }: AssignDialogProps) {
	const principals = usePrincipals();
	const agents = useMemo(
		() =>
			(principals ?? [])
				.filter((principal) => principal.kind === "agent" && principal.archived_at === null)
				.map(principalOption),
		[principals],
	);
	const [agentId, setAgentId] = useState("");
	const [instructions, setInstructions] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const agentLabelId = useId();
	const textId = useId();
	const errorId = useId();

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!agentId) {
			setError("Pick an agent.");
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const text = instructions.trim();
			const { assignment } = await api.call("assignments.create", {
				source,
				assignee_id: agentId,
				kind: "kickoff",
				...(text ? { instructions: text } : {}),
			});
			onAssigned(assignment);
		} catch (caught) {
			setError(errorMessage(caught));
			setBusy(false);
		}
	}

	return (
		<Dialog
			title="Assign to agent"
			description="The agent finds a time, prepares the agenda and brings the reply back for approval. Each person who can open this thread sees the progress."
			onClose={onClose}
			className="dialog-small"
		>
			<form onSubmit={(event) => void submit(event)} noValidate>
				<div className="dialog-body">
					<span id={agentLabelId} className="field-label">
						Agent
					</span>
					{principals === null ? (
						<p className="list-state" role="status">
							Loading the agents…
						</p>
					) : agents.length === 0 ? (
						<p className="list-state">This organization has no agents.</p>
					) : (
						<Select
							value={agentId}
							options={agents}
							onChange={(value) => {
								setAgentId(value);
								setError(null);
							}}
							label="Agent"
							placeholder="Pick an agent"
							aria-describedby={error ? errorId : undefined}
							data-autofocus
						/>
					)}
					<label htmlFor={textId} className="field-label">
						Instructions (optional)
					</label>
					<textarea
						id={textId}
						className="input"
						rows={4}
						maxLength={ASSIGNMENT_LIMITS.instructions}
						value={instructions}
						placeholder="For example: a 30-minute kickoff next week, with the agenda from the proposal."
						onChange={(event) => setInstructions(event.target.value)}
					/>
					{error && (
						<p id={errorId} className="form-error" role="alert">
							{error}
						</p>
					)}
				</div>
				<div className="dialog-actions">
					<button type="button" className="button" onClick={onClose}>
						Cancel
					</button>
					<button type="submit" className="button button-primary" disabled={busy || agents.length === 0}>
						{busy ? "Assigning…" : "Assign"}
					</button>
				</div>
			</form>
		</Dialog>
	);
}

import type { Assignment, AssignmentSourceInput } from "@asterra/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../../lib/api.ts";
import { Link } from "../../lib/router.tsx";
import { useToast } from "../../lib/toast.tsx";
import { approvalsPath } from "../../routes.ts";
import { useSession } from "../auth/session.tsx";
import { AssignDialog } from "./AssignDialog.tsx";
import {
	invitationText,
	replyOk,
	replyText,
	stateText,
	stepText,
	timeRangeText,
	waitingText,
	waitsOnMe,
} from "./assignments.ts";
import "./assignments.css";
import { notifyAssignmentChanged } from "./markers.ts";

type LoadState =
	| { status: "loading" }
	| { status: "ready"; assignment: Assignment | null }
	| { status: "error"; error: string };

interface AssignmentPanelProps {
	source: AssignmentSourceInput;
	/** True when the person can change the thread: the panel then offers "Assign to agent" and "Cancel". */
	canAssign: boolean;
}

/** The fields of assignments.list that select the thread of a source. */
function listFilter(source: AssignmentSourceInput) {
	return source.kind === "mail_thread"
		? { source_kind: source.kind, source_owner_id: source.mailbox_id, source_thread_id: source.thread_id }
		: { source_kind: source.kind, source_owner_id: source.room_id, source_thread_id: source.message_id };
}

/** A key of the source, so the panel loads again when the thread changes. */
function sourceKey(source: AssignmentSourceInput): string {
	const filter = listFilter(source);
	return `${filter.source_kind}:${filter.source_owner_id}:${filter.source_thread_id}`;
}

/**
 * The job of a thread: who has it, what waits on whom, and what became of the reply and of the invitation. The
 * server reads the state of the reply and of the invitation from the mailbox and the calendar at each load, so
 * the panel shows if they went out, not only what the agent reported. The panel loads again when the window gets
 * the focus. Without a job, a person who can change the thread gets "Assign to agent".
 */
export function AssignmentPanel({ source, canAssign }: AssignmentPanelProps) {
	const selfId = useSession().whoami.principal.id;
	const toast = useToast();
	const [state, setState] = useState<LoadState>({ status: "loading" });
	const [assigning, setAssigning] = useState(false);
	const [busy, setBusy] = useState(false);
	const key = sourceKey(source);
	const sourceRef = useRef(source);
	sourceRef.current = source;

	const load = useCallback(async () => {
		const loadedKey = key;
		try {
			const { assignments } = await api.call("assignments.list", {
				...listFilter(sourceRef.current),
				state: "all",
				limit: 1,
			});
			const newest = assignments[0];
			const assignment = newest ? (await api.call("assignments.get", { assignment_id: newest.id })).assignment : null;
			if (sourceKey(sourceRef.current) === loadedKey) setState({ status: "ready", assignment });
		} catch (error) {
			if (sourceKey(sourceRef.current) === loadedKey) setState({ status: "error", error: errorMessage(error) });
		}
	}, [key]);

	useEffect(() => {
		setState({ status: "loading" });
		void load();
		const onFocus = () => void load();
		window.addEventListener("focus", onFocus);
		return () => window.removeEventListener("focus", onFocus);
	}, [load]);

	async function cancel(assignment: Assignment) {
		setBusy(true);
		try {
			const result = await api.call("assignments.cancel", { assignment_id: assignment.id });
			setState({ status: "ready", assignment: result.assignment });
			notifyAssignmentChanged(assignment.source.kind, assignment.source.owner_id);
		} catch (error) {
			toast({ message: `The job was not canceled. ${errorMessage(error)}`, tone: "error" });
		} finally {
			setBusy(false);
		}
	}

	const dialog = assigning && (
		<AssignDialog
			source={source}
			onClose={() => setAssigning(false)}
			onAssigned={(assignment) => {
				setAssigning(false);
				setState({ status: "ready", assignment });
				notifyAssignmentChanged(assignment.source.kind, assignment.source.owner_id);
			}}
		/>
	);

	if (state.status === "loading") return null;
	if (state.status === "error") {
		return (
			<section className="assignment-panel" aria-label="Assignment" role="alert">
				<p className="assignment-line">The job of this thread did not load. {state.error}</p>
				<button type="button" className="button button-small" onClick={() => void load()}>
					Try again
				</button>
			</section>
		);
	}
	const assignment = state.assignment;
	if (!assignment) {
		if (!canAssign) return null;
		return (
			<div className="assignment-start">
				<button type="button" className="button button-small" onClick={() => setAssigning(true)}>
					Assign to agent
				</button>
				{dialog}
			</div>
		);
	}

	const open = assignment.state === "open";
	return (
		<section className="assignment-panel" aria-label="Assignment">
			<div className="assignment-head">
				<span className={`chip assignment-state assignment-state-${assignment.state}`}>
					{stateText(assignment.state)}
				</span>
				<span className="assignment-owner">
					Kickoff job of <strong>{assignment.assignee.display_name}</strong> (agent), assigned by{" "}
					{assignment.assigned_by.principal_id === selfId ? "you" : assignment.assigned_by.display_name}
				</span>
			</div>
			<p className="assignment-line" aria-live="polite">
				{waitingText(assignment, selfId)}
				{waitsOnMe(assignment, selfId) && assignment.reply && (
					<>
						{" "}
						<Link to={approvalsPath({ draftId: assignment.reply.draft_id })} className="button button-small">
							Review the reply
						</Link>
					</>
				)}
			</p>
			<ul className="assignment-outcome">
				{assignment.links.proposed_time && <li>Proposed time: {timeRangeText(assignment.links.proposed_time)}</li>}
				{assignment.links.agenda && <li>The agent linked an agenda in Drive.</li>}
				{assignment.reply && (
					<li className={replyOk(assignment.reply) ? "assignment-ok" : undefined}>{replyText(assignment.reply)}</li>
				)}
				{assignment.invitation && (
					<li className={assignment.invitation.went_out ? "assignment-ok" : "assignment-warn"}>
						{invitationText(assignment.invitation)}
					</li>
				)}
				{!assignment.reply && !assignment.invitation && open && (
					<li>The agent did not link a reply or an invitation yet.</li>
				)}
			</ul>
			{assignment.result_note && (
				<p className="assignment-line">
					<span className="assignment-quote-label">Note:</span>{" "}
					<span className="assignment-quote">{assignment.result_note}</span>
				</p>
			)}
			<details className="assignment-log">
				<summary>History ({assignment.steps.length})</summary>
				{assignment.instructions && (
					<p className="assignment-line">
						<span className="assignment-quote-label">Instructions:</span>{" "}
						<span className="assignment-quote">{assignment.instructions}</span>
					</p>
				)}
				<ol>
					{assignment.steps.map((step) => (
						<li key={step.id}>
							<time dateTime={step.at}>{new Date(step.at).toLocaleString("en-US")}</time> {step.actor.display_name}{" "}
							{stepText(step.action)}
							{step.note && <span className="assignment-quote">: {step.note}</span>}
						</li>
					))}
				</ol>
			</details>
			{canAssign && (
				<div className="assignment-actions">
					{open ? (
						<button
							type="button"
							className="button button-small"
							disabled={busy}
							onClick={() => void cancel(assignment)}
						>
							Cancel the job
						</button>
					) : (
						<button type="button" className="button button-small" onClick={() => setAssigning(true)}>
							Assign to agent
						</button>
					)}
					<button type="button" className="button button-small" disabled={busy} onClick={() => void load()}>
						Refresh
					</button>
				</div>
			)}
			{dialog}
		</section>
	);
}

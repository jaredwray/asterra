import type { AssignmentSource } from "@asterra/contracts";
import { chatPath, type JobFilter, threadPath } from "../../routes.ts";

// The rules and the texts of the Jobs page and of the "Assigned" chips, without the DOM and without the network.

/** The labels of the tabs of the list "Assigned by me". */
export const JOB_FILTER_LABELS: Readonly<Record<JobFilter, string>> = {
	open: "Open",
	closed: "Closed",
	all: "All",
};

/**
 * The page of the thread of a job. The own mailbox of the person has no id in the paths of Mail. A chat job has the
 * id of the first message of its thread, not its seq, so this path is its room. The Jobs page first reads the seq.
 */
export function threadTarget(source: AssignmentSource, selfId: string): string {
	if (source.kind === "chat_thread") return chatPath(source.owner_id);
	return threadPath(
		{ kind: "system", view: "all" },
		source.thread_id,
		source.owner_id === selfId ? null : source.owner_id,
	);
}

/** The kind of the thread of a job, for a row of the page. */
export function sourceText(source: AssignmentSource): string {
	return source.kind === "mail_thread" ? "Mail thread" : "Chat thread";
}

/** The tooltip of the chip of a thread that has an open job. */
export function chipTitle(agentName: string, assignedByName: string): string {
	return `${agentName} has the open job of this thread. ${assignedByName} gave it.`;
}

/** The accessible text after "Assigned" on a chip: the agent and the person who gave the job. */
export function chipLabel(agentName: string, assignedByName: string): string {
	return ` to ${agentName} by ${assignedByName}`;
}

/** The text of the list "Assigned by me" when it has no job. */
export function assignedEmptyText(filter: JobFilter): string {
	switch (filter) {
		case "open":
			return "You have no open jobs. Open a mail or chat thread and click Assign to agent.";
		case "closed":
			return "You have no closed jobs.";
		case "all":
			return "You did not give a job to an agent.";
	}
}

/** The ids that the cache does not have, each one time, in the order of the list. */
export function missingIds(ids: readonly string[], known: ReadonlySet<string>): string[] {
	return [...new Set(ids)].filter((id) => !known.has(id));
}

/** The ids in groups of at most `size`. */
export function chunks<T>(ids: readonly T[], size: number): T[][] {
	const groups: T[][] = [];
	for (let start = 0; start < ids.length; start += size) groups.push(ids.slice(start, start + size));
	return groups;
}

import type { Principal } from "@asterra/contracts";

// The words of an access that a thing gives everyone in the organization. Each screen with such an access uses them.

/** The access of each person of the organization, as text. */
export const EVERYONE = "Everyone in the organization";

/** The two choices for a thing that has members: a shared drive, a shared mailbox and a chat room. */
export const MEMBERS_OR_EVERYONE: readonly { value: "members" | "organization"; label: string }[] = [
	{ value: "members", label: "Only members" },
	{ value: "organization", label: EVERYONE },
];

/** The accounts that an access of the organization is also open to. */
export interface OpenKinds {
	open_to_agents: boolean;
	open_to_service_accounts: boolean;
}

/** An access for people only. */
export const PEOPLE_ONLY: OpenKinds = { open_to_agents: false, open_to_service_accounts: false };

/** The two settings of a value that has more fields, for the input of an operation. */
export function openKindsOf({ open_to_agents, open_to_service_accounts }: OpenKinds): OpenKinds {
	return { open_to_agents, open_to_service_accounts };
}

/** True when an access of the organization is open to an account of this kind. */
export function opensTo(kind: Principal["kind"], open: OpenKinds): boolean {
	return kind === "human" || (kind === "agent" ? open.open_to_agents : open.open_to_service_accounts);
}

/** The accounts that also have the access, as a sentence, or null for people only. */
export function openKindsText(open: OpenKinds): string | null {
	if (open.open_to_agents && open.open_to_service_accounts) return "Agents and service accounts also have this access.";
	if (open.open_to_agents) return "Agents also have this access.";
	return open.open_to_service_accounts ? "Service accounts also have this access." : null;
}

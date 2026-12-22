import {
	type DriveItem,
	type GeneralAccess,
	type GeneralRole,
	LINK_AUDIENCES,
	type LinkAudience,
	PUBLIC_KINDS,
} from "@asterra/contracts";
import type { IconName } from "../../lib/icons.tsx";

// The texts and the choices of the general access of an item: who can open it by its link, without a grant. The
// share dialog, the cards of Chat and the Node tests use them. The server has the last word.

/** The company-wide access of an item or of a shared drive, as text. */
export const EVERYONE = "Everyone in the company";

export const AUDIENCE_NAMES: Record<LinkAudience, string> = {
	restricted: "Only people with access",
	organization: EVERYONE,
	public: "Anyone with the link",
};

export const AUDIENCE_ICONS: Record<LinkAudience, IconName> = {
	restricted: "lock",
	organization: "team",
	public: "link",
};

/** The choice of an item without a setting of its own, when its drive or a folder is open to the company. */
export const SAME_ACCESS = "Same as its drive or folder";

/** The audiences that an item can have. Only a doc and a sheet can be public. */
export function audienceOptions(kind: DriveItem["kind"], inherits = false): { value: LinkAudience; label: string }[] {
	const canBePublic = (PUBLIC_KINDS as readonly string[]).includes(kind);
	return LINK_AUDIENCES.filter((audience) => audience !== "public" || canBePublic).map((audience) => ({
		value: audience,
		// The item cannot close what its drive or a folder opens, so "Only people with access" would not be true.
		label: audience === "restricted" && inherits ? SAME_ACCESS : AUDIENCE_NAMES[audience],
	}));
}

const CAN: Record<GeneralRole, string> = { viewer: "read", editor: "read and change" };

/** What the setting of an item means. */
export function audienceHint(audience: LinkAudience, role: GeneralRole): string {
	switch (audience) {
		case "public":
			return "Each person on the internet who has the link can read it. They do not sign in.";
		case "organization":
			return `Each person in the company who has the link can ${CAN[role]} it. Agents need their own access.`;
		default:
			return "Only the people and agents in the list can open the link.";
	}
}

/**
 * The company-wide access that an item gets from the shared drive and from the folders above it, as sentences. A
 * setting of the item itself cannot take it away.
 */
export function inheritedAccess(general: readonly GeneralAccess[], driveRole: GeneralRole | null): string[] {
	const lines: string[] = [];
	if (driveRole) lines.push(`${EVERYONE} can ${CAN[driveRole]} each item of this shared drive.`);
	const folders = general.filter((entry) => entry.inherited && entry.audience === "organization");
	if (folders.length > 0) {
		const role = folders.some((entry) => entry.role === "editor") ? "editor" : "viewer";
		lines.push(`${EVERYONE} can ${CAN[role]} it through a folder above.`);
	}
	return lines;
}

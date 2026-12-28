import type { DocumentVersion, DriveItem } from "@asterra/contracts";

// What the version history shows, without a page.

const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "full" });
const timeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });

export interface VersionDay {
	/** The day in the time zone of the person. */
	label: string;
	versions: DocumentVersion[];
}

/** The versions by the day of their last change, in the order of the list. */
export function versionDays(versions: readonly DocumentVersion[]): VersionDay[] {
	const days: VersionDay[] = [];
	for (const version of versions) {
		const label = dayFormat.format(new Date(version.modified_at));
		const last = days.at(-1);
		if (last?.label === label) last.versions.push(version);
		else days.push({ label, versions: [version] });
	}
	return days;
}

export function versionTime(version: DocumentVersion): string {
	return timeFormat.format(new Date(version.modified_at));
}

/** Who changed the document before this version. The server does not know it for each version. */
export function authorsText(version: Pick<DocumentVersion, "authors" | "more_authors">): string {
	const names = version.authors.map((author) => author.display_name);
	// A row has space for some names only.
	const shown = names.slice(0, 3);
	const more = names.length - shown.length + version.more_authors;
	if (shown.length === 0) return "Author not known";
	if (more > 0) return `${shown.join(", ")} and ${more} more`;
	return shown.length === 1 ? (shown[0] as string) : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
}

export function keepText(maxDays: number | null): string {
	return maxDays === null
		? "Older versions have no time limit. A long history keeps fewer versions."
		: `An older version goes away ${maxDays} days after a change replaced it.`;
}

/** True for a person who can delete versions: the owner of the item, or a manager of its shared drive. */
export function canDeleteVersions(item: Pick<DriveItem, "role">): boolean {
	return item.role === "owner" || item.role === "manager";
}

/** The version to show after a delete: the next older one, or the newest one when there is none. */
export function afterDelete(versions: readonly DocumentVersion[], deletedId: string): string | null {
	const index = versions.findIndex((version) => version.id === deletedId);
	const left = versions.filter((version) => version.id !== deletedId);
	return (left[index] ?? left.at(-1))?.id ?? null;
}

import type { DocumentVersion, DriveItem } from "@asterra/contracts";
import { api } from "../../lib/api.ts";
import { fullDate } from "../../lib/format.ts";
import { VersionContent } from "../versions/VersionHistory.tsx";
import { ReadOnlySheet } from "./ReadOnlySheet.tsx";

/** One older version of a sheet, in the read-only grid. */
export function SheetVersionView({ item, version }: { item: DriveItem; version: DocumentVersion }) {
	const read = (tabId?: string) =>
		api.call("sheets.get", {
			space_id: item.space_id,
			item_id: item.id,
			version_id: version.id,
			...(tabId === undefined ? {} : { tab_id: tabId }),
		});
	return (
		<VersionContent load={() => read()}>
			{(data) => <ReadOnlySheet name={`Version of ${fullDate(version.modified_at)}`} data={data} readTab={read} />}
		</VersionContent>
	);
}

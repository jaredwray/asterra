import type { DocumentVersion, DriveItem, OutputOf } from "@asterra/contracts";
import { useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api.ts";
import { base64ToBytes } from "../../lib/base64.ts";
import { fullDate } from "../../lib/format.ts";
import { VersionContent } from "../versions/VersionHistory.tsx";
import { DocEditor } from "./DocEditor.tsx";
import { DocImages } from "./images.ts";
import { contentToDoc } from "./schema.ts";

/** One older version of a doc, in the read-only editor. */
export function DocVersionView({ item, version }: { item: DriveItem; version: DocumentVersion }) {
	const place = { space_id: item.space_id, item_id: item.id, version_id: version.id };
	return (
		<VersionContent load={() => api.call("docs.get", place)}>
			{(data) => <DocVersion data={data} version={version} />}
		</VersionContent>
	);
}

function DocVersion({ data, version }: { data: OutputOf<"docs.get">; version: DocumentVersion }) {
	const doc = useMemo(() => contentToDoc(data.content), [data]);
	const [images, setImages] = useState<DocImages | null>(null);
	const versionId = version.id;
	useEffect(() => {
		const { space_id, id: item_id } = data.item;
		// The doc can have none of the images of the version, so each read names the version.
		const store = new DocImages({ spaceId: space_id, itemId: item_id }, undefined, async (image_id) => {
			const result = await api.call("docs.get_image", { space_id, item_id, image_id, version_id: versionId });
			return { type: result.image.mime_type, bytes: base64ToBytes(result.content_base64) };
		});
		store.setAll(data.images);
		setImages(store);
		return () => store.dispose();
	}, [data, versionId]);
	if (!images) return null;
	return (
		<DocEditor
			images={images}
			doc={doc}
			version={1}
			editable={false}
			label={`Text of the version of ${fullDate(version.modified_at)}`}
		/>
	);
}

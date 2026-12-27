import type { DocSocketEditor } from "@asterra/contracts";
import { initials } from "../../lib/format.ts";
import { cursorColor } from "./livePlugin.ts";

/** The avatars that show before the count of the others. */
const SHOWN = 3;

/** The people and the agents that have the doc open, without the person of this page. */
export function LiveEditors({ editors, ownId }: { editors: readonly DocSocketEditor[]; ownId: string }) {
	// A person with two tabs shows one time, with the higher role.
	const others = new Map<string, DocSocketEditor>();
	for (const editor of editors) {
		if (editor.principal_id === ownId || others.get(editor.principal_id)?.role === "editor") continue;
		others.set(editor.principal_id, editor);
	}
	if (others.size === 0) return null;
	const all = [...others.values()];
	const describe = (editor: DocSocketEditor) =>
		`${editor.display_name}${editor.kind === "human" ? "" : ` (${editor.kind})`}, ${editor.role === "editor" ? "can edit" : "can view"}`;
	const more = all.slice(SHOWN);
	return (
		<ul className="doc-editors" aria-label="Who has this doc open">
			{all.slice(0, SHOWN).map((editor) => (
				<li
					key={editor.principal_id}
					className={`avatar doc-editors-avatar doc-cursor-${cursorColor(editor.principal_id)}`}
					title={describe(editor)}
				>
					<span aria-hidden="true">{initials(editor.display_name)}</span>
					<span className="visually-hidden">{describe(editor)}</span>
				</li>
			))}
			{more.length > 0 && (
				<li className="avatar avatar-small doc-editors-avatar" title={more.map(describe).join("\n")}>
					<span aria-hidden="true">+{more.length}</span>
					<span className="visually-hidden">{more.map(describe).join(", ")}</span>
				</li>
			)}
			{/* A phone has room for one circle: the count of all. */}
			<li className="avatar avatar-small doc-editors-avatar doc-editors-total" title={all.map(describe).join("\n")}>
				<span aria-hidden="true">{all.length}</span>
				<span className="visually-hidden">{all.map(describe).join(", ")}</span>
			</li>
		</ul>
	);
}

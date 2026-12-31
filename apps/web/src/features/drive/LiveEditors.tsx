import { type DocSocketEditor, GENERAL_ROLES } from "@asterra/contracts";
import { initials } from "../../lib/format.ts";
import { cursorColor } from "./cursorColor.ts";

/** The avatars that show before the count of the others. */
const SHOWN = 3;

/** What each role can do, for the name of an avatar. */
const CAN: Record<DocSocketEditor["role"], string> = {
	editor: "can edit",
	commenter: "can comment",
	viewer: "can view",
};

export interface LiveEditorsProps {
	kind: "doc" | "sheet";
	editors: readonly DocSocketEditor[];
	ownId: string;
}

/** The people and the agents that have the doc or the sheet open, without the person of this page. */
export function LiveEditors({ kind, editors, ownId }: LiveEditorsProps) {
	// A person with two tabs shows one time, with the higher role.
	const others = new Map<string, DocSocketEditor>();
	for (const editor of editors) {
		if (editor.principal_id === ownId) continue;
		const before = others.get(editor.principal_id);
		// `GENERAL_ROLES` starts with the highest role.
		if (before && GENERAL_ROLES.indexOf(before.role) <= GENERAL_ROLES.indexOf(editor.role)) continue;
		others.set(editor.principal_id, editor);
	}
	if (others.size === 0) return null;
	const all = [...others.values()];
	const describe = (editor: DocSocketEditor) =>
		`${editor.display_name}${editor.kind === "human" ? "" : ` (${editor.kind})`}, ${CAN[editor.role]}`;
	const more = all.slice(SHOWN);
	return (
		<ul className="live-editors" aria-label={`Who has this ${kind} open`}>
			{all.slice(0, SHOWN).map((editor) => (
				<li
					key={editor.principal_id}
					className={`avatar live-editors-avatar live-color-${cursorColor(editor.principal_id)}`}
					title={describe(editor)}
				>
					<span aria-hidden="true">{initials(editor.display_name)}</span>
					<span className="visually-hidden">{describe(editor)}</span>
				</li>
			))}
			{more.length > 0 && (
				<li className="avatar avatar-small live-editors-avatar" title={more.map(describe).join("\n")}>
					<span aria-hidden="true">+{more.length}</span>
					<span className="visually-hidden">{more.map(describe).join(", ")}</span>
				</li>
			)}
			{/* A phone has room for one circle: the count of all. */}
			<li className="avatar avatar-small live-editors-avatar live-editors-total" title={all.map(describe).join("\n")}>
				<span aria-hidden="true">{all.length}</span>
				<span className="visually-hidden">{all.map(describe).join(", ")}</span>
			</li>
		</ul>
	);
}

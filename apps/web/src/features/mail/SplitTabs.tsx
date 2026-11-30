import type { InboxSplit, Label } from "@asterra/contracts";
import { splitTitle } from "./splits.ts";

interface SplitTabsProps {
	splits: readonly InboxSplit[];
	active: string | null;
	labelsById: ReadonlyMap<string, Label>;
	onSelect: (id: string) => void;
}

/** The tabs of the split inbox. Each tab shows its unread thread count. ` and ~ move to the next and the previous tab. */
export function SplitTabs({ splits, active, labelsById, onSelect }: SplitTabsProps) {
	return (
		<div className="split-tabs" role="tablist" aria-label="Inbox splits">
			{splits.map((split) => {
				const title = splitTitle(split, labelsById);
				const selected = split.id === active;
				return (
					<button
						key={split.id}
						type="button"
						role="tab"
						aria-selected={selected}
						className={selected ? "split-tab split-tab-active" : "split-tab"}
						title={`${title}: ${split.threads_total} conversations, ${split.threads_unread} unread`}
						onClick={() => onSelect(split.id)}
					>
						{title}
						{split.threads_unread > 0 && (
							<span className="split-tab-count">
								<span className="visually-hidden">, unread: </span>
								{split.threads_unread}
							</span>
						)}
					</button>
				);
			})}
		</div>
	);
}

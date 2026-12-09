import type { NativeWorkspace } from "@asterra/contracts";
import type { KeyboardEvent } from "react";
import { Icon } from "../lib/icons.tsx";
import { entryInitials, entryLabel } from "../lib/workspaceRail.ts";

interface WorkspaceRailProps {
	entries: readonly NativeWorkspace[];
	/** The hostname of this page. Only the entry of this page can show a hostname. */
	ownHost: string;
	onSwitch(key: string): void;
	onAdd(): void;
}

/**
 * The workspace rail of the Asterra app, at the left of the product rail: one button for each saved workspace, as
 * in Slack. The app gives no hostname of a different workspace (`apps/client/README.md` › F17).
 */
export function WorkspaceRail({ entries, ownHost, onSwitch, onAdd }: WorkspaceRailProps) {
	// The arrow keys move the focus between the buttons. Tab works as usual.
	function onKeyDown(event: KeyboardEvent<HTMLElement>) {
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button"));
		const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
		if (index < 0) return;
		event.preventDefault();
		const next = (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
		buttons[next]?.focus();
	}

	return (
		<nav className="workspace-rail" aria-label="Workspaces" onKeyDown={onKeyDown}>
			<ul className="workspace-rail-list">
				{entries.map((entry, index) => {
					const label = entryLabel(entry, index, ownHost);
					return (
						<li key={entry.key}>
							<button
								type="button"
								className="workspace-rail-button"
								aria-current={entry.current ? "true" : undefined}
								title={index < 9 ? `${label} (${index + 1})` : label}
								onClick={() => {
									if (!entry.current) onSwitch(entry.key);
								}}
							>
								<span aria-hidden="true">{entryInitials(label)}</span>
								<span className="visually-hidden">
									{label}
									{entry.unread ? ", unread" : ""}
								</span>
								{entry.unread && <span className="workspace-rail-dot" aria-hidden="true" />}
							</button>
						</li>
					);
				})}
			</ul>
			<button
				type="button"
				className="workspace-rail-button workspace-rail-add"
				aria-label="Add or manage workspaces"
				title="Add or manage workspaces"
				onClick={onAdd}
			>
				<Icon name="plus" size={18} />
			</button>
		</nav>
	);
}

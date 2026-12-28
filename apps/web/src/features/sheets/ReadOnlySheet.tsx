import "./sheets.css";
import type { PublicSheet } from "@asterra/contracts";
import { useCallback, useId, useMemo, useRef, useState } from "react";
import { errorMessage } from "../../lib/api.ts";
import { useToast } from "../../lib/toast.tsx";
import { toCellMap, viewCells } from "./cells.ts";
import { formatsOf } from "./formats.ts";
import { newTabMemory, SheetEditor, type TabMemory } from "./SheetEditor.tsx";
import { SheetTabs, tabElementId } from "./SheetTabs.tsx";

/** One tab of a sheet with the list of the tabs, as `sheets.get` and the public route return it. */
export type SheetData = Pick<PublicSheet, "tabs" | "tab_id" | "cells">;

const NO_CHANGE = () => {};

/** The grid and the tabs of a sheet that cannot change: a public sheet, or an older version. */
export function ReadOnlySheet({
	name,
	data,
	readTab,
}: {
	name: string;
	/** The first tab to show. */
	data: SheetData;
	readTab: (tabId: string) => Promise<SheetData>;
}) {
	const toast = useToast();
	const baseId = useId();
	const panelId = useId();
	const [shown, setShown] = useState(data);
	/** The tab that the reader selected. Its cells can still be on their way. */
	const [active, setActive] = useState(data.tab_id);
	const activeRef = useRef(active);
	const memories = useRef(new Map<string, TabMemory>());
	const loading = shown.tab_id !== active;
	const { cells, formats } = useMemo(() => {
		const map = toCellMap(loading ? [] : shown.cells);
		return { cells: viewCells(map), formats: formatsOf(map) };
	}, [shown, loading]);
	const inputOf = useCallback((cell: string) => cells.get(cell)?.input ?? "", [cells]);

	let memory = memories.current.get(active);
	if (!memory) {
		memory = newTabMemory();
		memories.current.set(active, memory);
	}

	async function select(tabId: string) {
		const before = activeRef.current;
		if (tabId === before) return;
		activeRef.current = tabId;
		setActive(tabId);
		try {
			const next = await readTab(tabId);
			if (activeRef.current === tabId) setShown(next);
		} catch (error) {
			if (activeRef.current !== tabId) return;
			activeRef.current = shown.tab_id;
			setActive(shown.tab_id);
			toast({ message: `The tab did not load. ${errorMessage(error)}`, tone: "error" });
		}
	}

	const index = shown.tabs.findIndex((tab) => tab.id === active);
	return (
		<>
			<div role="tabpanel" id={panelId} aria-labelledby={tabElementId(baseId, active)} className="sheet-panel">
				<SheetEditor
					key={active}
					name={`${name}, ${shown.tabs[index]?.name ?? ""}`}
					cells={cells}
					formats={formats}
					readOnly
					loading={loading}
					memory={memory}
					onSwitchTab={(step) => {
						const next = shown.tabs[index + step];
						if (next) void select(next.id);
					}}
					inputOf={inputOf}
					onCommit={NO_CHANGE}
					onFormat={NO_CHANGE}
				/>
			</div>
			<SheetTabs
				baseId={baseId}
				panelId={panelId}
				tabs={shown.tabs}
				activeTab={active}
				readOnly
				onSelect={(tabId) => void select(tabId)}
				onChange={async () => {}}
			/>
		</>
	);
}

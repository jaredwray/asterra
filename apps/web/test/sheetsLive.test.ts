import { type DocSocketEditor, SHEET_SOCKET_PROTOCOL, type SheetSocketEvent } from "@asterra/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SocketHandlers } from "../src/features/chat/socket.ts";
import { FALLBACK_MS, SheetLive, type SheetLiveState } from "../src/features/sheets/live.ts";

// The connection of a sheet page, with a fake server.

interface Opened {
	path: string;
	handlers: SocketHandlers;
	sent: string[];
	event(event: SheetSocketEvent): void;
}

const editor = (client: string, name: string, role: DocSocketEditor["role"] = "editor"): DocSocketEditor => ({
	principal_id: `prn_${name}`,
	kind: "human",
	display_name: name,
	client_id: client,
	role,
});
const hello = (revision: number): SheetSocketEvent => ({
	type: "hello",
	protocol: SHEET_SOCKET_PROTOCOL,
	revision,
	role: "editor",
	client_id: "me",
	resume_id: "resume",
});

function open() {
	const opened: Opened[] = [];
	const states: SheetLiveState[] = [];
	const events: string[] = [];
	const live = new SheetLive({
		spaceId: "drv_1",
		itemId: "itm_1",
		connect(path, handlers) {
			const one: Opened = {
				path,
				handlers,
				sent: [],
				event: (event) => handlers.message(JSON.stringify(event)),
			};
			opened.push(one);
			return { send: (data) => one.sent.push(data), close: () => {} };
		},
		onState: (state) => states.push(state),
		onRevision: (revision) => events.push(`revision ${revision}`),
		onComments: () => events.push("comments"),
		onMoved: (space) => events.push(`moved ${space}`),
		onRole: (role) => events.push(role),
		onEnd: () => events.push("end"),
	});
	const last = () => opened.at(-1) as Opened;
	return { live, opened, events, last, state: () => states.at(-1) };
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("the connection of a sheet", () => {
	it("shows the others with their cells, and drops each one that leaves or becomes a viewer", () => {
		const { last, state } = open();
		last().event(hello(1));
		last().event({ type: "editors", editors: [editor("me", "Ada"), editor("a", "Eve"), editor("b", "Bo")] });
		last().event({ type: "cursor", client_id: "a", tab_id: "tab_1", cell: "B2" });
		last().event({ type: "cursor", client_id: "b", tab_id: "tab_2", cell: "C3" });
		expect(state()?.editors.map((one) => one.display_name)).toEqual(["Eve", "Bo"]);
		expect(state()?.cells.map((one) => [one.name, one.tabId, one.cell])).toEqual([
			["Eve", "tab_1", "B2"],
			["Bo", "tab_2", "C3"],
		]);
		last().event({ type: "editors", editors: [editor("me", "Ada"), editor("b", "Bo", "viewer")] });
		expect(state()).toMatchObject({ editors: [{ display_name: "Bo" }], cells: [] });
	});

	it("sends the last selected cell, at most one time in each interval, and again after a new connection", () => {
		const { live, last, opened } = open();
		live.select("tab_1", "A1");
		vi.advanceTimersByTime(0);
		last().event(hello(1));
		vi.advanceTimersByTime(0);
		for (const cell of ["A2", "A3", "A4"]) live.select("tab_1", cell);
		vi.advanceTimersByTime(1000);
		const cells = (one: Opened) => one.sent.filter((data) => data !== "ping").map((data) => JSON.parse(data).cell);
		expect(cells(last())).toEqual(["A1", "A4"]);
		last().handlers.close(1006);
		vi.advanceTimersByTime(1000);
		expect(opened).toHaveLength(2);
		// The server closes the lost socket of the same client.
		expect(last().path).toContain("resume_id=resume");
		last().event(hello(1));
		vi.advanceTimersByTime(1000);
		expect(cells(last())).toEqual(["A4"]);
	});

	it("tells each revision, the role and a change of the comments, also those of a new connection, and says when no socket opens", () => {
		const { last, state, events } = open();
		last().event(hello(4));
		last().event({ type: "revision", revision: 5 });
		last().event({ type: "comments" });
		last().event({ type: "role", role: "viewer" });
		expect(state()).toMatchObject({ role: "viewer" });
		last().event({ type: "editors", editors: [editor("a", "Eve")] });
		last().handlers.close(1006);
		expect(state()).toMatchObject({ editors: [], connected: true });
		vi.advanceTimersByTime(FALLBACK_MS);
		expect(state()).toMatchObject({ connected: false, role: null });
		last().event(hello(9));
		expect(state()).toMatchObject({ connected: true, role: "editor" });
		// The comments can change while no socket is open.
		const first = ["revision 4", "editor", "comments"];
		const change = ["revision 5", "comments", "viewer"];
		expect(events).toEqual([...first, ...change, "revision 9", "editor", "comments"]);
	});

	it("follows the sheet to a different drive, and opens no socket after the access ended", () => {
		const { last, opened, events } = open();
		last().event(hello(1));
		last().event({ type: "moved", space_id: "drv_2" });
		last().handlers.close(4001);
		vi.advanceTimersByTime(1000);
		expect(last().path).toContain("/drv_2/itm_1");
		last().event({ type: "role", role: "viewer" });
		last().handlers.close(4003);
		vi.advanceTimersByTime(60_000);
		expect(opened).toHaveLength(2);
		expect(events).toEqual(["revision 1", "editor", "comments", "moved drv_2", "viewer", "end"]);
	});
});

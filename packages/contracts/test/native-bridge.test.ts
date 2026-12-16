import { expect, it } from "vitest";
import offlineVectors from "../../../fixtures/client/native-offline.json" with { type: "json" };
import vectors from "../../../fixtures/client/native-workspaces.json" with { type: "json" };
import { NativeOfflineState, NativeWorkspaces } from "../src/index.ts";

// The Rust core builds the same answers (apps/client/src-tauri/crates/core/tests/rail.rs). The parse must keep
// each field, so the core sends no field that the schema drops, and the schema needs no field that the core omits.

it("accepts each shared answer with no change, and refuses the invalid ones", () => {
	vectors.cases.forEach((testCase, index) => {
		const answer = {
			workspaces: testCase.answer.workspaces.map((entry, position) => ({
				...entry,
				key: (index * 100 + position).toString(16).padStart(16, "0"),
			})),
		};
		expect(NativeWorkspaces.parse(answer), testCase.name).toEqual(answer);
	});
	for (const answer of vectors.invalid)
		expect(NativeWorkspaces.safeParse(answer).success, JSON.stringify(answer).slice(0, 80)).toBe(false);
});

// The Rust core builds the answers of offline.get() and offline.set() (crates/core/tests/offline.rs reads the same
// file). The web app refuses an answer that does not parse, so a drift turns offline mode off on each device.
it("accepts each shared offline answer with no change, and refuses the invalid ones", () => {
	for (const answer of offlineVectors.valid) expect(NativeOfflineState.parse(answer)).toEqual(answer);
	for (const answer of offlineVectors.invalid)
		expect(NativeOfflineState.safeParse(answer).success, JSON.stringify(answer)).toBe(false);
});

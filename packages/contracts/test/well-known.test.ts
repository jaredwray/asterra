import { expect, it } from "vitest";
import vectors from "../../../fixtures/client/well-known.json" with { type: "json" };
import { WellKnownAsterra } from "../src/index.ts";

// The Rust parser of the app checks the same vectors (apps/client/src-tauri/crates/core/tests/well_known.rs).

it("accepts the shared valid documents and refuses the invalid ones", () => {
	for (const body of vectors.valid) expect(WellKnownAsterra.safeParse(body).success, JSON.stringify(body)).toBe(true);
	for (const body of vectors.invalid)
		expect(WellKnownAsterra.safeParse(body).success, JSON.stringify(body)).toBe(false);
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { openSecret, sealSecret } from "../src/platform/index.ts";

// Encryption at rest of the secrets that the Worker reads back. The key comes from ENCRYPTION_KEY.

const KEY = "seal-test-key-0123456789abcdefgh";
const OTHER_KEY = "seal-test-key-zyxwvutsrqponmlkji";
const SLOT = { purpose: "ai_settings.api_token", row: "1" };
const VALUE = "whsec_c2VjcmV0IHZhbHVlIMOpIOKCrA";
const sealed = { ENCRYPTION_KEY: KEY };

afterEach(() => vi.restoreAllMocks());

/** Each line that the Worker logs after this call. */
function logLines() {
	const spies = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
	return () => spies.flatMap((spy) => spy.mock.calls.map((args) => args.map(String).join(" ")));
}

describe("sealSecret and openSecret", () => {
	it("seal a value with a random IV, and open it only with the same key, purpose and row", async () => {
		const lines = logLines();
		const first = await sealSecret(sealed, SLOT, VALUE);
		const second = await sealSecret(sealed, SLOT, VALUE);
		expect(first).toMatch(/^[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
		expect(first).not.toContain(VALUE);
		expect(second).not.toBe(first);
		expect(await openSecret(sealed, SLOT, first)).toEqual({ ok: true, value: VALUE });
		expect(await openSecret(sealed, SLOT, second)).toEqual({ ok: true, value: VALUE });
		expect(lines()).toEqual([]);

		// A different key, a different purpose, a different row and a changed value do not open. No call throws.
		expect(await openSecret({ ENCRYPTION_KEY: OTHER_KEY }, SLOT, first)).toEqual({ ok: false, reason: "failed" });
		expect(await openSecret(sealed, { ...SLOT, purpose: "webhook_endpoints.secret" }, first)).toEqual({
			ok: false,
			reason: "failed",
		});
		expect(await openSecret(sealed, { ...SLOT, row: "2" }, first)).toEqual({ ok: false, reason: "failed" });
		const changed = `${first.slice(0, -1)}${first.endsWith("A") ? "B" : "A"}`;
		expect(await openSecret(sealed, SLOT, changed)).toEqual({ ok: false, reason: "failed" });
		// A value that is not sealed is never the secret: the Worker reads no plaintext.
		expect(await openSecret(sealed, SLOT, VALUE)).toEqual({ ok: false, reason: "failed" });
		for (const env of [{}, { ENCRYPTION_KEY: "x".repeat(31) }]) {
			expect(await openSecret(env, SLOT, first)).toEqual({ ok: false, reason: "no_key" });
		}

		// Each failure writes one error line with the purpose and the row. No line has the value or a key.
		const errors = lines();
		expect(errors).toHaveLength(7);
		expect(errors.map((line) => JSON.parse(line) as Record<string, unknown>)).toContainEqual({
			level: "error",
			msg: "sealed secret cannot open",
			purpose: SLOT.purpose,
			row: SLOT.row,
			reason: "no_key",
		});
		for (const secret of [VALUE, KEY, OTHER_KEY, first]) {
			expect(errors.filter((line) => line.includes(secret))).toEqual([]);
		}
	});

	it("write no secret without a key of 32 characters or more", async () => {
		const lines = logLines();
		const short = "x".repeat(31);
		for (const env of [{}, { ENCRYPTION_KEY: "" }, { ENCRYPTION_KEY: short }]) {
			await expect(sealSecret(env, SLOT, VALUE)).rejects.toMatchObject({
				code: "unavailable",
				message: expect.stringContaining("ENCRYPTION_KEY"),
			});
		}
		expect(lines().filter((line) => line.includes(short) || line.includes(VALUE))).toEqual([]);
		const stored = await sealSecret({ ENCRYPTION_KEY: "x".repeat(32) }, SLOT, VALUE);
		expect(await openSecret({ ENCRYPTION_KEY: "x".repeat(32) }, SLOT, stored)).toEqual({ ok: true, value: VALUE });
	});
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { openSecret, SEALED_PREFIX, sealSecret } from "../src/platform/index.ts";

// Encryption at rest of the secrets that the Worker reads back. The key comes from ENCRYPTION_KEY.

const KEY = "seal-test-key-0123456789abcdefgh";
const OTHER_KEY = "seal-test-key-zyxwvutsrqponmlkji";
const SLOT = { purpose: "ai_settings.api_token", row: "1" };
const VALUE = "whsec_c2VjcmV0IHZhbHVlIMOpIOKCrA";
const sealed = { ENCRYPTION_KEY: KEY };
/** A value that the version 1 seal (before the row in the additional data) wrote for `SLOT.purpose` with `KEY`. */
const V1_VALUE = "enc:v1:lloN-5DeGH_ajfnz.-Owrf_V3y8VQqJnXlqYQUnPR8w5SHoFRjJZjIqlsnfPhoZ4XcZGwxrlNO6LCmQYK";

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
		expect(first).toMatch(/^enc:v2:[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
		expect(first).not.toContain(VALUE);
		expect(second).not.toBe(first);
		expect(await openSecret(sealed, SLOT, first)).toEqual({ ok: true, value: VALUE });
		expect(await openSecret(sealed, SLOT, second)).toEqual({ ok: true, value: VALUE });
		expect(lines()).toEqual([]);

		// A different key, a different purpose, a different row and a changed value do not open. No call throws.
		expect(await openSecret({ ENCRYPTION_KEY: OTHER_KEY }, SLOT, first)).toEqual({
			ok: false,
			reason: "failed",
		});
		expect(await openSecret(sealed, { ...SLOT, purpose: "webhook_endpoints.secret" }, first)).toEqual({
			ok: false,
			reason: "failed",
		});
		expect(await openSecret(sealed, { ...SLOT, row: "2" }, first)).toEqual({ ok: false, reason: "failed" });
		// A version that this Worker does not know, as after a rollback, is not plaintext. It does not open.
		expect(await openSecret(sealed, SLOT, `enc:v3:${first.slice(SEALED_PREFIX.length)}`)).toEqual({
			ok: false,
			reason: "failed",
		});
		const changed = `${first.slice(0, -1)}${first.endsWith("A") ? "B" : "A"}`;
		expect(await openSecret(sealed, SLOT, changed)).toEqual({ ok: false, reason: "failed" });
		expect(await openSecret(sealed, SLOT, `${SEALED_PREFIX}not a sealed value`)).toEqual({
			ok: false,
			reason: "failed",
		});
		expect(await openSecret({}, SLOT, first)).toEqual({ ok: false, reason: "no_key" });
		expect(await openSecret({ ENCRYPTION_KEY: "short" }, SLOT, first)).toEqual({
			ok: false,
			reason: "bad_key",
		});

		// Each failure writes one error line with the purpose. No line has the value or a key.
		const errors = lines();
		expect(errors).toHaveLength(8);
		expect(errors.map((line) => JSON.parse(line) as Record<string, unknown>)).toContainEqual({
			level: "error",
			msg: "sealed secret cannot open",
			purpose: SLOT.purpose,
			row: SLOT.row,
			reason: "no_key",
		});
		for (const secret of [VALUE, KEY, OTHER_KEY, first.slice(SEALED_PREFIX.length)]) {
			expect(errors.filter((line) => line.includes(secret))).toEqual([]);
		}
	});

	it("keep plaintext without the key, and read plaintext from before the key", async () => {
		expect(await sealSecret({}, SLOT, VALUE)).toBe(VALUE);
		expect(await sealSecret({ ENCRYPTION_KEY: "" }, SLOT, VALUE)).toBe(VALUE);
		// A row from before the key opens with the key, without the key and with a short key.
		for (const env of [sealed, {}, { ENCRYPTION_KEY: "short" }]) {
			expect(await openSecret(env, SLOT, VALUE)).toEqual({ ok: true, value: VALUE });
		}
	});

	it("write no secret with a key of fewer than 32 characters", async () => {
		const lines = logLines();
		const short = "x".repeat(31);
		await expect(sealSecret({ ENCRYPTION_KEY: short }, SLOT, VALUE)).rejects.toMatchObject({
			code: "unavailable",
			message: expect.stringContaining("ENCRYPTION_KEY Worker secret must have at least 32 characters"),
		});
		expect(lines().filter((line) => line.includes(short) || line.includes(VALUE))).toEqual([]);
		expect(await sealSecret({ ENCRYPTION_KEY: "x".repeat(32) }, SLOT, VALUE)).toMatch(/^enc:v2:/);
	});

	it("refuse a plaintext that a reader cannot tell from a sealed value", async () => {
		for (const env of [sealed, {}]) {
			for (const prefix of [SEALED_PREFIX, "enc:v1:", "enc:v3:"]) {
				await expect(sealSecret(env, SLOT, `${prefix}abc`)).rejects.toMatchObject({ code: "invalid" });
			}
		}
	});

	// A value from before the row was in the additional data stays readable until its next write.
	it("open a version 1 value with its key and purpose in each row", async () => {
		const lines = logLines();
		for (const row of ["1", "2"]) {
			expect(await openSecret(sealed, { ...SLOT, row }, V1_VALUE)).toEqual({ ok: true, value: VALUE });
		}
		expect(await openSecret({ ENCRYPTION_KEY: OTHER_KEY }, SLOT, V1_VALUE)).toEqual({ ok: false, reason: "failed" });
		expect(await openSecret(sealed, { ...SLOT, purpose: "webhook_endpoints.secret" }, V1_VALUE)).toEqual({
			ok: false,
			reason: "failed",
		});
		expect(await openSecret({}, SLOT, V1_VALUE)).toEqual({ ok: false, reason: "no_key" });
		expect(lines().filter((line) => line.includes(VALUE) || line.includes(KEY))).toEqual([]);
	});
});

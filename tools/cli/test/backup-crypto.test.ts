import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decrypt, encrypt, MAGIC, newEncryption, openEncryption, SEGMENT_BYTES } from "../src/backup/crypto.ts";
import { Refusal } from "../src/errors.ts";

// A low cost keeps the test fast. The repository stores the cost, so a real repository uses the default.
const FAST = { n: 1024, r: 8, p: 1 };

describe("the encryption of a backup repository", () => {
	const { info, key } = newEncryption("correct horse battery staple", FAST);

	it.each([0, 1, SEGMENT_BYTES - 1, SEGMENT_BYTES, SEGMENT_BYTES + 1, 3 * SEGMENT_BYTES + 17])(
		"opens what it seals (%i bytes)",
		(size) => {
			const plain = randomBytes(size);
			const sealed = encrypt(key, plain);
			expect(sealed.subarray(0, MAGIC.length)).toEqual(MAGIC);
			expect(decrypt(key, sealed, "f").equals(plain)).toBe(true);
		},
	);

	it("gives a new file key to each file, so the same bytes seal to different bytes", () => {
		const plain = Buffer.from("same text");
		expect(encrypt(key, plain).equals(encrypt(key, plain))).toBe(false);
	});

	it("refuses a changed byte, a cut file, swapped segments and a file of a different key", () => {
		const plain = randomBytes(3 * SEGMENT_BYTES);
		const sealed = encrypt(key, plain);
		const flipped = Buffer.from(sealed);
		flipped.writeUInt8(flipped.readUInt8(MAGIC.length + 16 + 100) ^ 1, MAGIC.length + 16 + 100);
		expect(() => decrypt(key, flipped, "f")).toThrow(Refusal);
		// The cut is at a segment edge, so only the last flag finds it.
		const segment = SEGMENT_BYTES + 16;
		const cut = sealed.subarray(0, MAGIC.length + 16 + 2 * segment);
		expect(() => decrypt(key, cut, "f")).toThrow(Refusal);
		const head = sealed.subarray(0, MAGIC.length + 16);
		const first = sealed.subarray(head.length, head.length + segment);
		const second = sealed.subarray(head.length + segment, head.length + 2 * segment);
		const rest = sealed.subarray(head.length + 2 * segment);
		expect(() => decrypt(key, Buffer.concat([head, second, first, rest]), "f")).toThrow(Refusal);
		const other = newEncryption("a different passphrase", FAST).key;
		expect(() => decrypt(other, sealed, "f")).toThrow(Refusal);
	});

	it("finds a wrong passphrase before it reads a file, and opens with the right one", () => {
		expect(openEncryption("correct horse battery staple", info).equals(key)).toBe(true);
		expect(() => openEncryption("wrong", info)).toThrow(/passphrase is not the passphrase/);
		expect(JSON.stringify(info)).not.toContain(key.toString("base64"));
	});
});

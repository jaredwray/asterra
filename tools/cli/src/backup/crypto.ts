// The encryption of a backup repository. It uses only Node built-ins.
// - The repository key is scrypt of the passphrase, with the salt and the cost in asterra-backup.json.
// - A check value (an HMAC of a fixed text with the key) finds a wrong passphrase before a file is read.
// - Each file has its own key: HKDF-SHA-256 of the repository key with a random salt of the file.
// - The plain bytes go in segments of 64 KiB. AES-256-GCM seals each segment. The nonce is the number of the
//   segment (11 bytes) and a last flag (1 byte), so a reorder, a cut or a change of a segment fails to open.
import {
	createCipheriv,
	createDecipheriv,
	createHmac,
	hkdfSync,
	randomBytes,
	scryptSync,
	timingSafeEqual,
} from "node:crypto";
import { Refusal } from "../errors.ts";

export const MAGIC = Buffer.from("ASTBK\x01", "latin1");
export const SEGMENT_BYTES = 64 * 1024;
const TAG_BYTES = 16;
const SALT_BYTES = 16;

export interface KdfParams {
	n: number;
	r: number;
	p: number;
}

export const DEFAULT_KDF: KdfParams = { n: 32768, r: 8, p: 1 };

export interface EncryptionInfo extends KdfParams {
	cipher: "aes-256-gcm-segments";
	kdf: "scrypt";
	/** base64 */
	salt: string;
	/** base64 of the first 16 bytes of HMAC-SHA-256(key, "asterra-backup-key-check") */
	check: string;
}

function keyCheck(key: Buffer): Buffer {
	return createHmac("sha256", key).update("asterra-backup-key-check").digest().subarray(0, 16);
}

function scrypt(passphrase: string, salt: Buffer, params: KdfParams): Buffer {
	return scryptSync(passphrase, salt, 32, { N: params.n, r: params.r, p: params.p, maxmem: 256 * params.n * params.r });
}

/** Makes the encryption of a new repository. Returns its description and the key. */
export function newEncryption(
	passphrase: string,
	params: KdfParams = DEFAULT_KDF,
): { info: EncryptionInfo; key: Buffer } {
	const salt = randomBytes(SALT_BYTES);
	const key = scrypt(passphrase, salt, params);
	return {
		info: {
			cipher: "aes-256-gcm-segments",
			kdf: "scrypt",
			...params,
			salt: salt.toString("base64"),
			check: keyCheck(key).toString("base64"),
		},
		key,
	};
}

/** The key of a repository. Throws a `Refusal` for a wrong passphrase. */
export function openEncryption(passphrase: string, info: EncryptionInfo): Buffer {
	if (info.cipher !== "aes-256-gcm-segments" || info.kdf !== "scrypt") {
		throw new Refusal(`The repository uses ${info.cipher} with ${info.kdf}, which this CLI does not know.`);
	}
	const { n, r, p } = info;
	const valid =
		Number.isInteger(n) &&
		n >= 1024 &&
		n <= 2 ** 20 &&
		(n & (n - 1)) === 0 &&
		Number.isInteger(r) &&
		r >= 1 &&
		r <= 32 &&
		Number.isInteger(p) &&
		p >= 1 &&
		p <= 16;
	if (!valid || typeof info.salt !== "string" || typeof info.check !== "string") {
		throw new Refusal("The encryption settings in asterra-backup.json are damaged.");
	}
	const key = scrypt(passphrase, Buffer.from(info.salt, "base64"), info);
	const expected = Buffer.from(info.check, "base64");
	const actual = keyCheck(key);
	if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
		throw new Refusal("The passphrase is not the passphrase of this backup repository.");
	}
	return key;
}

function nonce(index: number, last: boolean): Buffer {
	const value = Buffer.alloc(12);
	value.writeUIntBE(index, 5, 6);
	value[11] = last ? 1 : 0;
	return value;
}

function fileKey(key: Buffer, salt: Buffer): Buffer {
	return Buffer.from(hkdfSync("sha256", key, salt, "asterra-backup-file-v1", 32));
}

/** Seals the bytes of one file. */
export function encrypt(key: Buffer, plain: Buffer): Buffer {
	const salt = randomBytes(SALT_BYTES);
	const k = fileKey(key, salt);
	const parts: Buffer[] = [MAGIC, salt];
	const count = Math.max(1, Math.ceil(plain.length / SEGMENT_BYTES));
	for (let index = 0; index < count; index++) {
		const chunk = plain.subarray(index * SEGMENT_BYTES, (index + 1) * SEGMENT_BYTES);
		const cipher = createCipheriv("aes-256-gcm", k, nonce(index, index === count - 1));
		parts.push(cipher.update(chunk), cipher.final(), cipher.getAuthTag());
	}
	return Buffer.concat(parts);
}

/** Opens the bytes of one file. Throws a `Refusal` when a byte changed, a segment is missing or the key is wrong. */
export function decrypt(key: Buffer, sealed: Buffer, name: string): Buffer {
	const damaged = () => new Refusal(`The backup file ${name} is damaged, or it is not of this repository.`);
	if (sealed.length < MAGIC.length + SALT_BYTES + TAG_BYTES || !sealed.subarray(0, MAGIC.length).equals(MAGIC)) {
		throw damaged();
	}
	const k = fileKey(key, sealed.subarray(MAGIC.length, MAGIC.length + SALT_BYTES));
	const parts: Buffer[] = [];
	let offset = MAGIC.length + SALT_BYTES;
	for (let index = 0; offset < sealed.length; index++) {
		const length = Math.min(SEGMENT_BYTES + TAG_BYTES, sealed.length - offset);
		if (length < TAG_BYTES) throw damaged();
		const last = offset + length >= sealed.length;
		const body = sealed.subarray(offset, offset + length - TAG_BYTES);
		const decipher = createDecipheriv("aes-256-gcm", k, nonce(index, last));
		decipher.setAuthTag(sealed.subarray(offset + length - TAG_BYTES, offset + length));
		try {
			parts.push(decipher.update(body), decipher.final());
		} catch {
			throw damaged();
		}
		offset += length;
	}
	return Buffer.concat(parts);
}

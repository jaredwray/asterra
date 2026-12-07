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

/**
 * The largest memory of scrypt (128 * N * r bytes) that a repository can ask for: N = 2^18 with r = 16 is 512 MiB.
 * A larger setting is refused. `maxmem` is twice that value, so Node does not refuse a valid setting.
 */
const MAX_KDF_MEMORY = 512 * 1024 * 1024;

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
		(n & (n - 1)) === 0 &&
		Number.isInteger(r) &&
		r >= 1 &&
		128 * n * r <= MAX_KDF_MEMORY &&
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

/**
 * Seals a file as a stream: give the plain bytes in any parts to `push`, then call `finish`. The output is the same as
 * `encrypt` of all the bytes. A segment goes out only when the next byte comes, because the last segment has a flag.
 */
export class Sealer {
	readonly #key: Buffer;
	#header: Buffer | null;
	#pending: Buffer[] = [];
	#pendingBytes = 0;
	#index = 0;

	constructor(key: Buffer) {
		const salt = randomBytes(SALT_BYTES);
		this.#key = fileKey(key, salt);
		this.#header = Buffer.concat([MAGIC, salt]);
	}

	#segment(plain: Buffer, last: boolean): Buffer {
		const cipher = createCipheriv("aes-256-gcm", this.#key, nonce(this.#index++, last));
		return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
	}

	#start(out: Buffer[]): void {
		if (this.#header !== null) {
			out.push(this.#header);
			this.#header = null;
		}
	}

	push(plain: Buffer): Buffer[] {
		const out: Buffer[] = [];
		this.#start(out);
		this.#pending.push(plain);
		this.#pendingBytes += plain.length;
		// Keep more than one segment, so the segment that goes out is never the last one.
		if (this.#pendingBytes <= SEGMENT_BYTES) return out;
		const all = this.#pending.length === 1 ? (this.#pending[0] as Buffer) : Buffer.concat(this.#pending);
		let offset = 0;
		while (all.length - offset > SEGMENT_BYTES) {
			out.push(this.#segment(all.subarray(offset, offset + SEGMENT_BYTES), false));
			offset += SEGMENT_BYTES;
		}
		this.#pending = [all.subarray(offset)];
		this.#pendingBytes = all.length - offset;
		return out;
	}

	finish(): Buffer[] {
		const out: Buffer[] = [];
		this.#start(out);
		out.push(this.#segment(Buffer.concat(this.#pending), true));
		this.#pending = [];
		this.#pendingBytes = 0;
		return out;
	}
}

/**
 * Opens a sealed file as a stream: give the sealed bytes to `push`, then call `finish`. Throws a `Refusal` when a byte
 * changed, a segment is missing or the key is wrong. A segment opens only when the next byte comes or at the end.
 */
export class Opener {
	readonly #root: Buffer;
	readonly #name: string;
	#key: Buffer | null = null;
	#buffer: Buffer = Buffer.alloc(0);
	#index = 0;

	constructor(key: Buffer, name: string) {
		this.#root = key;
		this.#name = name;
	}

	#damaged(): Refusal {
		return new Refusal(`The backup file ${this.#name} is damaged, or it is not of this repository.`);
	}

	#open(sealed: Buffer, last: boolean): Buffer {
		if (sealed.length < TAG_BYTES || this.#key === null) throw this.#damaged();
		const decipher = createDecipheriv("aes-256-gcm", this.#key, nonce(this.#index++, last));
		decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
		try {
			return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES)), decipher.final()]);
		} catch {
			throw this.#damaged();
		}
	}

	push(sealed: Buffer): Buffer[] {
		this.#buffer = Buffer.concat([this.#buffer, sealed]);
		if (this.#key === null) {
			if (this.#buffer.length < MAGIC.length + SALT_BYTES) return [];
			if (!this.#buffer.subarray(0, MAGIC.length).equals(MAGIC)) throw this.#damaged();
			this.#key = fileKey(this.#root, this.#buffer.subarray(MAGIC.length, MAGIC.length + SALT_BYTES));
			this.#buffer = this.#buffer.subarray(MAGIC.length + SALT_BYTES);
		}
		const out: Buffer[] = [];
		const full = SEGMENT_BYTES + TAG_BYTES;
		// A full segment opens only when more bytes follow it: else it can be the last segment.
		while (this.#buffer.length > full) {
			out.push(this.#open(this.#buffer.subarray(0, full), false));
			this.#buffer = this.#buffer.subarray(full);
		}
		return out;
	}

	finish(): Buffer[] {
		if (this.#key === null) throw this.#damaged();
		const out = [this.#open(this.#buffer, true)];
		this.#buffer = Buffer.alloc(0);
		return out;
	}
}

/** Seals the bytes of one file. */
export function encrypt(key: Buffer, plain: Buffer): Buffer {
	const sealer = new Sealer(key);
	return Buffer.concat([...sealer.push(plain), ...sealer.finish()]);
}

/** Opens the bytes of one file. Throws a `Refusal` when a byte changed, a segment is missing or the key is wrong. */
export function decrypt(key: Buffer, sealed: Buffer, name: string): Buffer {
	const opener = new Opener(key, name);
	return Buffer.concat([...opener.push(sealed), ...opener.finish()]);
}

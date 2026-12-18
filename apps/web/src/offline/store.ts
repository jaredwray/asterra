import { operations } from "@asterra/contracts";
import type { Whoami } from "../features/auth/session.tsx";
import { base64ToBytes } from "../lib/base64.ts";

const encoder = new TextEncoder();

// The saved data of offline mode, in IndexedDB (`apps/client/README.md` › Offline mode). The record `start` keeps
// the answer of `account.whoami` (phase 4). Phase 5 adds the answers of read operations (`saved.ts`), each with a
// meta row, and the record `sync` of the read-ahead. The key from the Rust core encrypts each record with AES-GCM.
// Without the key, a record is not readable: the core deletes the key when offline mode goes off, at the end of the
// key, at a sign-in of a different person and at the removal of the workspace.

const DATABASE = "asterra-offline";
const STORE = "records";
/** The plain facts of each saved answer: its time, its size and its group. The limits and the removal rules read them. */
const META = "meta";

/** The name of the record of the start. */
export const START_RECORD = "start";

/** An encrypted record, as IndexedDB keeps it. */
export interface StoredRecord {
	iv: Uint8Array<ArrayBuffer>;
	data: ArrayBuffer;
}

/**
 * The plain facts of a saved answer. `group` and `ref` are names that the key makes (`nameOf`), so the database
 * shows no id of a mailbox, a room, a calendar or a thread. `family` and `kind` are names of the code only.
 */
export interface RecordMeta {
	/** The time of the save, in milliseconds. */
	at: number;
	/** The length of the ciphertext, in bytes. */
	size: number;
	family: "mail" | "chat" | "calendar" | "drive" | "people";
	/** The mailbox, the room, the calendar or the drive of the answer, or null. */
	group: string | null;
	/** The operation, or "calendar.events" for the saved calendar. */
	kind: string;
	/** The thread of an answer of `mail.get_thread` and `mail.get_message`. */
	ref?: string;
	/** The fingerprint of a saved thread (`threadFingerprint`). The read-ahead reads the thread again when it changes. */
	tag?: string;
}

/** The records of offline mode. A test gives fakes with two `Map`s. */
export interface OfflineRecords {
	get(name: string): Promise<StoredRecord | undefined>;
	/** Writes a record, and its meta row in the same transaction. Without `meta`, the record has no meta row. */
	put(name: string, record: StoredRecord, meta?: RecordMeta): Promise<void>;
	delete(names: readonly string[]): Promise<void>;
	metas(): Promise<(RecordMeta & { name: string })[]>;
	/** Deletes each record and each meta row. */
	clear(): Promise<void>;
}

/** The saved start: the answer of `account.whoami` and the time of the last sync. */
export interface SavedStart {
	v: 1;
	whoami: Whoami;
	synced_at: number;
}

let opening: Promise<IDBDatabase | null> | null = null;

function open(): Promise<IDBDatabase | null> {
	if (opening) return opening;
	const attempt = new Promise<IDBDatabase | null>((resolve) => {
		let failed = false;
		const fail = () => {
			failed = true;
			resolve(null);
		};
		try {
			// Version 2 adds the store of the meta rows (phase 5).
			const request = indexedDB.open(DATABASE, 2);
			request.onupgradeneeded = () => {
				const database = request.result;
				if (!database.objectStoreNames.contains(STORE)) database.createObjectStore(STORE);
				if (!database.objectStoreNames.contains(META)) database.createObjectStore(META);
			};
			request.onsuccess = () => {
				const database = request.result;
				// A blocked open can still succeed later. A later call opened its own connection by then.
				if (failed) {
					database.close();
					return;
				}
				// A window of a newer build opens a newer version. This window then closes its connection. The next call
				// opens again: an older build cannot open the newer version, so it keeps nothing, but its removals work.
				database.onversionchange = () => {
					database.close();
					opening = null;
				};
				resolve(database);
			};
			request.onerror = fail;
			request.onblocked = fail;
		} catch {
			fail();
		}
	});
	opening = attempt;
	// After a failure, the next call tries again. Without this, `clear` does nothing for the life of the page.
	void attempt.then((database) => {
		if (database === null && opening === attempt) opening = null;
	});
	return attempt;
}

/**
 * False when the browser reports that the database does not exist. `open` creates the database, and a device with
 * offline mode off must keep no file. Thus `clear` does not open a database that does not exist. A browser with
 * no `indexedDB.databases` gives true.
 */
async function exists(): Promise<boolean> {
	if (opening) return true;
	try {
		if (typeof indexedDB.databases !== "function") return true;
		return (await indexedDB.databases()).some((database) => database.name === DATABASE);
	} catch {
		return true;
	}
}

/** Runs `work` in one transaction on the stores. Gives undefined when the database does not open or the work fails. */
function transaction<T>(
	mode: IDBTransactionMode,
	work: (stores: { records: IDBObjectStore; meta: IDBObjectStore }) => IDBRequest<T> | undefined,
): Promise<T | undefined> {
	return open().then(
		(database) =>
			new Promise((resolve) => {
				if (!database) return resolve(undefined);
				try {
					const tx = database.transaction([STORE, META], mode);
					const pending = work({ records: tx.objectStore(STORE), meta: tx.objectStore(META) });
					tx.oncomplete = () => resolve(pending?.result);
					tx.onerror = () => resolve(undefined);
					tx.onabort = () => resolve(undefined);
				} catch {
					resolve(undefined);
				}
			}),
	);
}

/** The records in IndexedDB. A browser that refuses IndexedDB keeps nothing. */
export function indexedDbRecords(): OfflineRecords {
	return {
		get: (name) => transaction<StoredRecord | undefined>("readonly", ({ records }) => records.get(name)),
		async put(name, record, meta) {
			await transaction("readwrite", (stores) => {
				stores.records.put(record, name);
				if (meta) stores.meta.put(meta, name);
				else stores.meta.delete(name);
				return undefined;
			});
		},
		async delete(names) {
			if (names.length === 0) return;
			await transaction("readwrite", (stores) => {
				for (const name of names) {
					stores.records.delete(name);
					stores.meta.delete(name);
				}
				return undefined;
			});
		},
		async metas() {
			const rows: (RecordMeta & { name: string })[] = [];
			await transaction("readonly", ({ meta }) => {
				const cursor = meta.openCursor();
				cursor.onsuccess = () => {
					const at = cursor.result;
					if (!at) return;
					rows.push({ ...(at.value as RecordMeta), name: String(at.key) });
					at.continue();
				};
				return undefined;
			});
			return rows;
		},
		async clear() {
			if (!(await exists())) return;
			await transaction("readwrite", (stores) => {
				stores.records.clear();
				stores.meta.clear();
				return undefined;
			});
		},
	};
}

/** The key of the core, for AES-GCM. The page cannot export it. */
export function importKey(base64: string): Promise<CryptoKey> {
	return crypto.subtle.importKey("raw", base64ToBytes(base64), "AES-GCM", false, ["encrypt", "decrypt"]);
}

/**
 * The key that makes the names of the saved answers (HMAC-SHA-256), from the key of the core (HKDF). The names then
 * show no id, no label and no query, and a different key gives different names. The page cannot export it.
 */
export async function importNameKey(base64: string): Promise<CryptoKey> {
	const raw = await crypto.subtle.importKey("raw", base64ToBytes(base64), "HKDF", false, ["deriveKey"]);
	return crypto.subtle.deriveKey(
		{ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode("asterra-offline names v1") },
		raw,
		{ name: "HMAC", hash: "SHA-256", length: 256 },
		false,
		["sign"],
	);
}

/** A name that the key makes from a text: base64url of its HMAC. */
export async function nameOf(key: CryptoKey, text: string): Promise<string> {
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(text)));
	return btoa(String.fromCharCode(...mac))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");
}

/** Encrypts a value. The name of the record is the additional data, so a record cannot move to a different name. */
export async function seal(key: CryptoKey, name: string, value: unknown): Promise<StoredRecord> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const plain = encoder.encode(JSON.stringify(value));
	const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(name) }, key, plain);
	return { iv, data };
}

/** Decrypts a record. A different key, or a changed record, gives undefined. */
export async function unseal(key: CryptoKey, name: string, record: StoredRecord): Promise<unknown> {
	try {
		const plain = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: record.iv, additionalData: encoder.encode(name) },
			key,
			record.data,
		);
		return JSON.parse(new TextDecoder().decode(plain));
	} catch {
		return undefined;
	}
}

export async function saveStart(records: OfflineRecords, key: CryptoKey, start: SavedStart): Promise<void> {
	await records.put(START_RECORD, await seal(key, START_RECORD, start));
}

/** The saved start, or null when there is none, or it does not open with this key. */
export async function readStart(records: OfflineRecords, key: CryptoKey): Promise<SavedStart | null> {
	const record = await records.get(START_RECORD);
	if (!record) return null;
	const value = (await unseal(key, START_RECORD, record)) as Partial<SavedStart> | undefined;
	if (value?.v !== 1 || typeof value.synced_at !== "number") return null;
	// A record of the phase 4 build has no `session_ends_at`.
	const whoami = operations["account.whoami"].output.safeParse({ session_ends_at: null, ...value.whoami });
	return whoami.success ? { v: 1, whoami: whoami.data, synced_at: value.synced_at } : null;
}

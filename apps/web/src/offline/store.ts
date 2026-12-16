import { operations } from "@asterra/contracts";
import type { Whoami } from "../features/auth/session.tsx";
import { base64ToBytes } from "../lib/base64.ts";

// The saved data of offline mode, in IndexedDB (`apps/client/README.md` › Offline mode). Phase 4 keeps one record:
// the start, with the answer of `account.whoami`. Phase 5 adds the answers of read operations. The key from the
// Rust core encrypts each record with AES-GCM. Without the key, a record is not readable: the core deletes the key
// when offline mode goes off, at the end of the key, at a sign-in of a different person and at the removal of the
// workspace.

const DATABASE = "asterra-offline";
const STORE = "records";

/** The name of the record of the start. */
export const START_RECORD = "start";

/** An encrypted record, as IndexedDB keeps it. */
export interface StoredRecord {
	iv: Uint8Array<ArrayBuffer>;
	data: ArrayBuffer;
}

/** The records of offline mode. A test passes a `Map`. */
export interface OfflineRecords {
	get(name: string): Promise<StoredRecord | undefined>;
	put(name: string, record: StoredRecord): Promise<void>;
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
	opening ??= new Promise((resolve) => {
		try {
			const request = indexedDB.open(DATABASE, 1);
			request.onupgradeneeded = () => {
				request.result.createObjectStore(STORE);
			};
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => resolve(null);
			request.onblocked = () => resolve(null);
		} catch {
			resolve(null);
		}
	});
	return opening;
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

function run<T>(mode: IDBTransactionMode, request: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
	return open().then(
		(database) =>
			new Promise((resolve) => {
				if (!database) return resolve(undefined);
				try {
					const pending = request(database.transaction(STORE, mode).objectStore(STORE));
					pending.onsuccess = () => resolve(pending.result);
					pending.onerror = () => resolve(undefined);
				} catch {
					resolve(undefined);
				}
			}),
	);
}

/** The records in IndexedDB. A browser that refuses IndexedDB keeps nothing. */
export function indexedDbRecords(): OfflineRecords {
	return {
		get: (name) => run<StoredRecord | undefined>("readonly", (store) => store.get(name)),
		async put(name, record) {
			await run("readwrite", (store) => store.put(record, name));
		},
		async clear() {
			if (!(await exists())) return;
			await run("readwrite", (store) => store.clear());
		},
	};
}

/** The key of the core, for AES-GCM. The page cannot export it. */
export function importKey(base64: string): Promise<CryptoKey> {
	return crypto.subtle.importKey("raw", base64ToBytes(base64), "AES-GCM", false, ["encrypt", "decrypt"]);
}

const encoder = new TextEncoder();

/** Encrypts a value. The name of the record is the additional data, so a record cannot move to a different name. */
async function seal(key: CryptoKey, name: string, value: unknown): Promise<StoredRecord> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const plain = encoder.encode(JSON.stringify(value));
	const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(name) }, key, plain);
	return { iv, data };
}

/** Decrypts a record. A different key, or a changed record, gives undefined. */
async function unseal(key: CryptoKey, name: string, record: StoredRecord): Promise<unknown> {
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
	const whoami = operations["account.whoami"].output.safeParse(value.whoami);
	return whoami.success ? { v: 1, whoami: whoami.data, synced_at: value.synced_at } : null;
}

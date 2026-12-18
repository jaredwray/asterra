import { ApiError, type createClient, type OperationName, operations } from "@asterra/contracts";
import { type CalendarRecord, putRange, readRange } from "./calendarRecord.ts";
import { connectionDown, noteNoAnswer } from "./connection.ts";
import { OFFLINE_LIMITS } from "./limits.ts";
import { calendarKey, SAVED_OPERATIONS, type SavedRule } from "./savedOperations.ts";
import {
	importKey,
	importNameKey,
	indexedDbRecords,
	nameOf,
	type OfflineRecords,
	type RecordMeta,
	seal,
	unseal,
} from "./store.ts";

// The saved data of offline mode (`apps/client/README.md` › The saved data). A wrapper of the typed client saves
// the answer of each operation of a fixed list (`savedOperations.ts`), by operation and input. When the network
// fails, it gives the saved answer, with a mark. It never gives a saved answer after an error answer of the
// server. The store is open only while offline mode is on in the app: in a browser, the wrapper changes nothing.
//
// This module must not import `lib/api.ts` or `mode.ts`: `lib/api.ts` imports it.

export type Call = ReturnType<typeof createClient>["call"];
type Input = Record<string, unknown>;
type Answer = Record<string, unknown>;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The app does not write an equal answer of a polled operation again in this time. The saved mark stays this near. */
const SAME_ANSWER_MS = 5 * 60_000;

/** The record of the read-ahead. It has no meta row, so no limit removes it. */
const SYNC_RECORD = "sync";

/** The saved answer of a read is not on the device. */
export class NotSaved extends TypeError {
	constructor() {
		super("Not available offline. This is not saved on this device.");
		this.name = "NotSaved";
	}
}

/** A change with no network. The app does not keep it. */
export class NeedsConnection extends TypeError {
	constructor() {
		super("This needs a connection.");
		this.name = "NeedsConnection";
	}
}

/** The saved mark of each answer from the store: the time of its save. */
const marks = new WeakMap<object, number>();

/** The time that the app saved this answer, or null for an answer of the server. */
export function savedAt(answer: unknown): number | null {
	return typeof answer === "object" && answer !== null ? (marks.get(answer) ?? null) : null;
}

/** Gives an answer the saved mark of a time. A copy of a saved answer keeps its mark this way. */
export function markSaved<T extends object>(answer: T, at: number): T {
	marks.set(answer, at);
	return answer;
}

const mark = markSaved;

/** JSON with sorted keys and with no undefined field, so one input always gives one name. */
export function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, item]) => item !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

/**
 * Asks the core if the key is still live: true, false (the key ended or changed), or null when the core gives no
 * answer, for example in a locked app.
 */
export type KeyCheck = () => Promise<boolean | null>;

interface Keys {
	base64: string;
	principalId: string;
	seal: CryptoKey;
	names: CryptoKey;
	check: KeyCheck | undefined;
}

/** The plain value of a saved answer, before the encryption. */
interface SavedValue {
	v: 1;
	op: string;
	input: string;
	at: number;
	answer: unknown;
}

/** The state of the read-ahead (`dataSync.ts`). */
export interface SyncState {
	v: 1;
	mail: Record<string, { version: number; at: number; complete: boolean }>;
	calendar: { cursor: string; min: number; max: number; zone: string } | null;
}

export function createSavedData(deps: {
	records: OfflineRecords;
	now(): number;
	rules?: Partial<Record<OperationName, SavedRule>>;
}) {
	const rules = deps.rules ?? SAVED_OPERATIONS;
	let keys: Keys | null = null;
	/** The count of the calls of `open` and `close`. An `open` that a later call passed during its work sets no keys. */
	let turn = 0;
	/** The last answer that the app wrote for each polled operation, by record name: its JSON and the time. */
	let lastWrites = new Map<string, { text: string; at: number }>();
	/** The last list of the groups of each family in this page, so an equal list deletes nothing again. */
	let lastGroups = new Map<string, string>();
	/** The pages of a calendar read that has more pages, by calendar and range. */
	let calendarPages = new Map<string, unknown[]>();

	/** Each write goes through this chain, so the writes of one name do not cross. */
	let chain: Promise<unknown> = Promise.resolve();
	function enqueue(work: () => Promise<unknown>): Promise<void> {
		const next = chain.then(work).catch(() => {});
		chain = next;
		return next.then(() => {});
	}

	/** Deletes records. A polled answer that the app wrote before can be one of them, so the next answer writes again. */
	async function remove(names: readonly string[]): Promise<void> {
		lastWrites = new Map();
		await deps.records.delete(names);
	}

	const recordName = (current: Keys, op: string, input: Input) => nameOf(current.names, `${op}\n${canonical(input)}`);
	const groupName = (current: Keys, family: string, id: string) => nameOf(current.names, `${family}:${id}`);
	const refName = (current: Keys, id: string) => nameOf(current.names, `thread:${id}`);
	const tagName = (current: Keys, value: string) => nameOf(current.names, `tag:${value}`);
	const calendarName = (current: Keys, calendar: string) => nameOf(current.names, `calendar.events\n${calendar}`);

	async function readValue(current: Keys, name: string): Promise<SavedValue | null> {
		const record = await deps.records.get(name);
		if (!record) return null;
		const value = (await unseal(current.seal, name, record)) as Partial<SavedValue> | undefined;
		if (value?.v !== 1 || typeof value.at !== "number" || typeof value.op !== "string") return null;
		return value as SavedValue;
	}

	/** Encrypts and writes. A store that closed, or opened with a different key, during the work writes nothing. */
	async function writeValue(current: Keys, name: string, value: SavedValue, meta: Omit<RecordMeta, "size"> | null) {
		const record = await seal(current.seal, name, value);
		if (keys !== current) return;
		await deps.records.put(name, record, meta ? { ...meta, size: record.data.byteLength } : undefined);
	}

	async function metaOf(current: Keys, rule: SavedRule, op: string, input: Input, answer: Answer | undefined) {
		const group = rule.group?.(input, answer) ?? null;
		const ref = answer ? (rule.ref?.(input, answer) ?? null) : null;
		const meta: Omit<RecordMeta, "size"> = {
			at: deps.now(),
			family: rule.family,
			group: group === null ? null : await groupName(current, rule.family, group),
			kind: op,
		};
		if (ref !== null) meta.ref = await refName(current, ref);
		if (answer && rule.tag) meta.tag = await tagName(current, rule.tag(input, answer));
		return meta;
	}

	/** The saved answer of a read, or null. */
	async function read(current: Keys, op: string, input: Input): Promise<{ answer: unknown; at: number } | null> {
		const name = await recordName(current, op, input);
		const value = await readValue(current, name);
		// The name is a hash: the value tells the operation and the input again.
		if (!value || value.op !== op || value.input !== canonical(input)) return null;
		return { answer: value.answer, at: value.at };
	}

	/** Deletes each record of a family whose group is not in the list. */
	async function keepGroups(current: Keys, family: RecordMeta["family"], ids: readonly string[]): Promise<void> {
		const list = canonical([...ids].sort());
		if (lastGroups.get(family) === list) return;
		const keep = new Set(await Promise.all(ids.map((id) => groupName(current, family, id))));
		const gone = (await deps.records.metas())
			.filter((meta) => meta.family === family && meta.group !== null && !keep.has(meta.group))
			.map((meta) => meta.name);
		if (keys !== current) return;
		await remove(gone);
		lastGroups.set(family, list);
	}

	async function deleteGroup(current: Keys, family: RecordMeta["family"], id: string): Promise<void> {
		const group = await groupName(current, family, id);
		const names = (await deps.records.metas())
			.filter((meta) => meta.family === family && meta.group === group)
			.map((meta) => meta.name);
		await remove(names);
		lastGroups.delete(family);
	}

	/** A refusal of the server: delete the saved record of the read, or the whole group. */
	async function refuse(current: Keys, rule: SavedRule, op: string, input: Input, code: "forbidden" | "not_found") {
		const what = rule.refused?.(code) ?? (code === "forbidden" ? "group" : "record");
		const group = rule.calendar ? calendarKey(input) : (rule.group?.(input) ?? null);
		if (rule.calendar) {
			// The saved calendar of a person who removed the grant, or of a calendar that does not exist now.
			if (group !== "own") await deleteGroup(current, rule.family, group as string);
			return;
		}
		if (what === "group" && group !== null) await deleteGroup(current, rule.family, group);
		else await remove([await recordName(current, op, input)]);
	}

	// The saved calendar: one record for each calendar (`calendarRecord.ts`).

	const rangeOf = (input: Input) => ({
		min: Date.parse(String(input.time_min)),
		max: Date.parse(String(input.time_max)),
		zone: typeof input.time_zone === "string" ? input.time_zone : "UTC",
	});

	async function saveCalendarPage(current: Keys, input: Input, answer: Answer): Promise<void> {
		const calendar = calendarKey(input);
		const range = rangeOf(input);
		const pagesKey = canonical([calendar, input.time_min, input.time_max, range.zone]);
		const events = (answer.events as unknown[] | undefined) ?? [];
		const pages = input.cursor === undefined ? [] : calendarPages.get(pagesKey);
		// A later page of a read whose first page this page did not see: nothing to save.
		if (!pages) return;
		pages.push(...events);
		if (answer.next_cursor !== null) {
			calendarPages.set(pagesKey, pages);
			return;
		}
		calendarPages.delete(pagesKey);
		const name = await calendarName(current, calendar);
		const before = await readValue(current, name);
		const record = putRange(
			(before?.answer as CalendarRecord | undefined) ?? null,
			range,
			pages as Parameters<typeof putRange>[2],
			deps.now(),
		);
		const meta: Omit<RecordMeta, "size"> = {
			at: deps.now(),
			family: "calendar",
			group: await groupName(current, "calendar", calendar),
			kind: "calendar.events",
		};
		await writeValue(
			current,
			name,
			{ v: 1, op: "calendar.events", input: calendar, at: deps.now(), answer: record },
			meta,
		);
	}

	async function readCalendar(current: Keys, input: Input): Promise<Answer | null> {
		// A saved range has one page.
		if (input.cursor !== undefined) return null;
		const calendar = calendarKey(input);
		const value = await readValue(current, await calendarName(current, calendar));
		if (value?.op !== "calendar.events" || value.input !== calendar) return null;
		const found = readRange(value.answer as CalendarRecord, rangeOf(input));
		return found ? mark({ events: found.events, next_cursor: null }, found.at) : null;
	}

	async function saved(current: Keys, rule: SavedRule, op: string, input: Input): Promise<unknown> {
		if (rule.calendar) return readCalendar(current, input);
		const found = await read(current, op, input);
		if (!found || typeof found.answer !== "object" || found.answer === null) return null;
		return mark(found.answer, found.at);
	}

	const asAnswer = (value: unknown): Answer | null =>
		typeof value === "object" && value !== null ? (value as Answer) : null;

	/** Deletes the records of one operation in one group. With `refs`, only the records of these references go. */
	async function deleteKindIn(
		current: Keys,
		family: RecordMeta["family"],
		id: string,
		kind: string,
		refs: readonly string[] | null,
	): Promise<void> {
		const group = await groupName(current, family, id);
		const only = refs ? new Set(await Promise.all(refs.map((ref) => refName(current, ref)))) : null;
		const names = (await deps.records.metas())
			.filter((meta) => meta.family === family && meta.group === group && meta.kind === kind)
			.filter((meta) => only === null || (meta.ref !== undefined && only.has(meta.ref)))
			.map((meta) => meta.name);
		await remove(names);
	}

	function save(current: Keys, rule: SavedRule, op: string, input: Input, answer: Answer): void {
		if (rule.calendar) {
			void enqueue(() => saveCalendarPage(current, input, answer));
			return;
		}
		void enqueue(async () => {
			const value = rule.strip ? rule.strip(answer) : answer;
			const name = await recordName(current, op, input);
			// A poll gives the same answer again and again: the record of a short time before is still correct.
			const text = rule.polled ? canonical(value) : null;
			const last = lastWrites.get(name);
			const same = last !== undefined && last.text === text && deps.now() - last.at < SAME_ANSWER_MS;
			if (!same) {
				const stale = rule.stale ? await read(current, op, input) : null;
				const meta = await metaOf(current, rule, op, input, answer);
				await writeValue(current, name, { v: 1, op, input: canonical(input), at: deps.now(), answer: value }, meta);
				const wrong = rule.stale?.(asAnswer(stale?.answer), value);
				const group = rule.group?.(input, answer);
				if (wrong && group) await deleteKindIn(current, rule.family, group, wrong.kind, wrong.refs);
				if (text !== null && keys === current) lastWrites.set(name, { text, at: deps.now() });
			}
			const list = rule.groups?.(input, answer);
			if (list) await keepGroups(current, list.family, list.ids);
		});
	}

	/**
	 * The saved answer, only while the core still has the key. The app can stay open with no network after the end
	 * of the key, and the keys in memory must not read the store then. A key that ended closes the store.
	 */
	async function savedIfLive(current: Keys, rule: SavedRule, name: string, input: Input): Promise<unknown> {
		const live = current.check ? await current.check().catch(() => null) : true;
		if (live === false && keys === current) {
			turn += 1;
			reset();
		}
		if (live !== true || keys !== current) return null;
		return saved(current, rule, name, input).catch(() => null);
	}

	function wrap(call: Call): Call {
		const wrapped = async (name: OperationName, ...args: unknown[]) => {
			const current = keys;
			const run = () => (call as (name: OperationName, ...args: unknown[]) => Promise<unknown>)(name, ...args);
			if (!current) return run();
			const input = { ...((args[0] ?? {}) as Input) };
			const rule = rules[name];
			if (!rule || (rule.when && !rule.when(input))) {
				try {
					return await run();
				} catch (error) {
					if (!(error instanceof TypeError)) throw error;
					noteNoAnswer();
					// The chat outbox keeps its messages that wait, as it does today.
					if (!operations[name].annotations.readOnly && name !== "chat.post_message") throw new NeedsConnection();
					throw error;
				}
			}
			// While the server does not answer, a saved answer shows at once.
			if (connectionDown()) {
				const found = await savedIfLive(current, rule, name, input);
				if (found) return found;
			}
			try {
				const answer = (await run()) as Answer;
				if (keys === current) save(current, rule, name, input, answer);
				return answer;
			} catch (error) {
				if (error instanceof ApiError) {
					if (error.code === "forbidden" || error.code === "not_found") {
						const code = error.code;
						await enqueue(() => refuse(current, rule, name, input, code));
					}
					// An error answer of the server never gives a saved answer.
					throw error;
				}
				if (!(error instanceof TypeError)) throw error;
				noteNoAnswer();
				const found = await savedIfLive(current, rule, name, input);
				if (found) return found;
				throw new NotSaved();
			}
		};
		return wrapped as Call;
	}

	/** Removes the keys and each fact of the page about the records. */
	function reset(): void {
		keys = null;
		lastGroups = new Map();
		calendarPages = new Map();
		lastWrites = new Map();
	}

	/** Runs `work` with the keys that are open now. Gives undefined when the store is not open. */
	function withKeys<T>(work: (current: Keys) => Promise<T>): Promise<T | undefined> {
		const current = keys;
		return current ? work(current) : Promise.resolve(undefined);
	}

	return {
		/** Opens the store with the key of the core. The same key and principal change nothing. */
		async open(keyBase64: string, principalId: string, check?: KeyCheck): Promise<void> {
			if (keys?.base64 === keyBase64 && keys.principalId === principalId) return;
			// A different key or person: the old keys go before the import, so no read uses them during it.
			reset();
			const mine = ++turn;
			const [sealKey, names] = await Promise.all([importKey(keyBase64), importNameKey(keyBase64)]);
			// A `close`, or a later `open`, ran during the import: its result stays.
			if (mine !== turn) return;
			keys = { base64: keyBase64, principalId, seal: sealKey, names, check };
		},
		/** Closes the store at once: the keys go, and a write that waits writes nothing. */
		close(): void {
			turn += 1;
			reset();
		},
		isOpen(): boolean {
			return keys !== null;
		},
		wrap,

		// For the read-ahead (`dataSync.ts`).

		/** The saved answer of a read, or null. */
		read: (op: string, input: Input) => withKeys((current) => read(current, op, input)).then((found) => found ?? null),
		/** The fingerprint of each saved thread, as a name, or null for a thread that is not saved. */
		async savedTags(inputs: readonly Input[]): Promise<(string | null)[]> {
			const found = await withKeys(async (current) => {
				const tags = new Map((await deps.records.metas()).map((meta) => [meta.name, meta.tag ?? null]));
				const names = await Promise.all(inputs.map((input) => recordName(current, "mail.get_thread", input)));
				return names.map((name) => tags.get(name) ?? null);
			});
			return found ?? inputs.map(() => null);
		},
		/** The saved calendar of a calendar, or null. */
		calendar: (calendar: string) =>
			withKeys(async (current) => {
				const value = await readValue(current, await calendarName(current, calendar));
				return value?.op === "calendar.events" && value.input === calendar ? (value.answer as CalendarRecord) : null;
			}).then((found) => found ?? null),
		/** The name of a fingerprint, to compare with `savedTag`. */
		tagOf: (value: string) => withKeys((current) => tagName(current, value)).then((found) => found ?? null),
		/** Changes a saved answer in place: `change` gets the saved answer and gives the new one. */
		modify<T>(op: string, input: Input, change: (current: T | null) => T | null): Promise<void> {
			return withKeys(async (current) => {
				const rule = rules[op as OperationName];
				if (!rule) return;
				await enqueue(async () => {
					const found = await read(current, op, input);
					const next = change((found?.answer as T | undefined) ?? null);
					if (next === null) return;
					const name = await recordName(current, op, input);
					const meta = await metaOf(current, rule, op, input, next as Answer);
					await writeValue(current, name, { v: 1, op, input: canonical(input), at: deps.now(), answer: next }, meta);
				});
			}).then(() => {});
		},
		/** Changes the saved calendar of a calendar in place. */
		modifyCalendar(calendar: string, change: (current: CalendarRecord | null) => CalendarRecord | null): Promise<void> {
			return withKeys(async (current) => {
				const name = await calendarName(current, calendar);
				await enqueue(async () => {
					const before = await readValue(current, name);
					const next = change((before?.answer as CalendarRecord | undefined) ?? null);
					if (next === null) return;
					const meta: Omit<RecordMeta, "size"> = {
						at: before?.at ?? deps.now(),
						family: "calendar",
						group: await groupName(current, "calendar", calendar),
						kind: "calendar.events",
					};
					await writeValue(
						current,
						name,
						{ v: 1, op: "calendar.events", input: calendar, at: meta.at, answer: next },
						meta,
					);
				});
			}).then(() => {});
		},
		/** Deletes each record of a family whose group is not in the list. */
		keepGroups: (family: RecordMeta["family"], ids: readonly string[]) =>
			withKeys((current) => enqueue(() => keepGroups(current, family, ids))).then(() => {}),
		/** Deletes the records of one operation in one group, for example the replies of a room. */
		deleteKind: (family: RecordMeta["family"], id: string, kind: string, refs?: readonly string[]) =>
			withKeys((current) => enqueue(() => deleteKindIn(current, family, id, kind, refs ?? null))).then(() => {}),
		/**
		 * The rule of a saved thread: it stays only while a saved thread list of its mailbox names it. A page of an
		 * older read of the inbox chain (with a cursor, saved before `runStart`) goes first.
		 */
		pruneThreads: (mailbox: string, runStart: number) =>
			withKeys((current) =>
				enqueue(async () => {
					const group = await groupName(current, "mail", mailbox);
					const metas = (await deps.records.metas()).filter((meta) => meta.family === "mail" && meta.group === group);
					const named = new Set<string>();
					const old: string[] = [];
					for (const meta of metas.filter((item) => item.kind === "mail.list_threads")) {
						const value = await readValue(current, meta.name);
						if (!value) continue;
						const input = JSON.parse(value.input) as Input;
						if (input.cursor !== undefined && meta.at < runStart) {
							old.push(meta.name);
							continue;
						}
						for (const thread of ((value.answer as Answer).threads as { id: string }[] | undefined) ?? []) {
							named.add(await refName(current, thread.id));
						}
					}
					const gone = metas
						.filter((meta) => (meta.kind === "mail.get_thread" || meta.kind === "mail.get_message") && meta.ref)
						.filter((meta) => !named.has(meta.ref as string))
						.map((meta) => meta.name);
					if (keys !== current) return;
					await remove([...old, ...gone]);
				}),
			).then(() => {}),
		/**
		 * The limits: each record older than `recordDays` goes, then the oldest records go while the total size is over
		 * `totalBytes`. Gives the families that lost a record.
		 */
		enforceLimits: async (
			limits: { recordDays: number; totalBytes: number } = OFFLINE_LIMITS,
		): Promise<Set<RecordMeta["family"]>> => {
			const families = new Set<RecordMeta["family"]>();
			await withKeys((current) =>
				enqueue(async () => {
					const metas = await deps.records.metas();
					const cutoff = deps.now() - limits.recordDays * DAY_MS;
					const gone = new Set(metas.filter((meta) => meta.at < cutoff).map((meta) => meta.name));
					let total = metas.filter((meta) => !gone.has(meta.name)).reduce((sum, meta) => sum + meta.size, 0);
					for (const meta of [...metas].sort((a, b) => a.at - b.at)) {
						if (total <= limits.totalBytes) break;
						if (gone.has(meta.name)) continue;
						gone.add(meta.name);
						total -= meta.size;
					}
					if (keys !== current) return;
					await remove([...gone]);
					for (const meta of metas) if (gone.has(meta.name)) families.add(meta.family);
				}),
			);
			return families;
		},
		/** The state of the read-ahead, or null. */
		readState: () =>
			withKeys(async (current) => {
				const value = await readValue(current, SYNC_RECORD);
				return value?.op === SYNC_RECORD ? (value.answer as SyncState) : null;
			}).then((found) => found ?? null),
		writeState: (state: SyncState) =>
			withKeys((current) =>
				enqueue(() =>
					writeValue(current, SYNC_RECORD, { v: 1, op: SYNC_RECORD, input: "", at: deps.now(), answer: state }, null),
				),
			).then(() => {}),
		/** Waits for each write that waits. */
		settled: (): Promise<void> => chain.then(() => {}),
	};
}

export type SavedData = ReturnType<typeof createSavedData>;

let cached: SavedData | null = null;

/** The saved data of this page. It opens only in the app, while offline mode is on. */
export function savedData(): SavedData {
	cached ??= createSavedData({ records: indexedDbRecords(), now: () => Date.now() });
	return cached;
}

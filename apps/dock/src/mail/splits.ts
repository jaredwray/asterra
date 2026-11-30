/**
 * The split inbox: tabs of the inbox, one for each label split, then the split `other`. A thread is in the
 * first split whose label one of its messages has. So each inbox thread is in one split.
 */

/** The meta key of the label splits of the mailbox: a JSON list of label ids. Absent for the default. */
export const INBOX_SPLITS_KEY = "inbox_splits";

/** The id of the split of the inbox threads that are in no label split. */
export const OTHER_SPLIT = "other";

/** The saved label ids, or null when the mailbox uses the default or the value is not a list. */
export function readSplitIds(raw: string | null): string[] | null {
	if (raw === null) return null;
	try {
		const value = JSON.parse(raw) as unknown;
		if (!Array.isArray(value)) return null;
		return value.filter((id): id is string => typeof id === "string");
	} catch {
		return null;
	}
}

/**
 * An SQL expression that gives the position of the split of a thread: the index of the first label of `ids`
 * that a message of the thread has, or `ids.length` for the split `other`. `threadExpr` is the SQL of the
 * thread id. The params come in the order of `ids`.
 */
export function splitPositionSql(threadExpr: string, ids: readonly string[]): { sql: string; params: string[] } {
	if (ids.length === 0) return { sql: "0", params: [] };
	const cases = ids.map(
		(_, index) =>
			`WHEN EXISTS (SELECT 1 FROM messages sm JOIN message_labels sl ON sl.message_seq = sm.seq WHERE sm.thread_id = ${threadExpr} AND sl.label_id = ?) THEN ${index}`,
	);
	return { sql: `CASE ${cases.join(" ")} ELSE ${ids.length} END`, params: [...ids] };
}

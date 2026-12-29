import { AutoDeleteMode, MAIL_LIMITS, type MailOrgSettings } from "@asterra/contracts";

/**
 * Auto delete of a mailbox. It erases mail that stayed in Trash or Spam for a number of days, and no other mail.
 * The column `messages.binned_at` is the time when a message went to Trash or Spam. The alarm of the mailbox looks
 * one time each day. The raw object of an erased message waits in the table `blob_deletes` until R2 deleted it.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** The time between two looks at Trash and Spam. */
export const AUTO_DELETE_CHECK_MS = DAY_MS;
/** The time until the next look when the directory did not answer. */
export const AUTO_DELETE_RETRY_MS = 60 * 60 * 1000;
/** The messages that one pass of the alarm erases. More messages wait for the next pass, which comes at once. */
export const AUTO_DELETE_BATCH = 100;
/** The time after the last step of a restore in which the mailbox erases nothing. */
export const RESTORE_PAUSE_MS = DAY_MS;

/** The meta key of the time of the next look. Absent while no mail is in Trash or Spam. */
export const AUTO_DELETE_NEXT_KEY = "auto_delete_next_at";
/** The meta key of the time until which a restore stops auto delete. */
export const RESTORE_PAUSE_KEY = "auto_delete_paused_until";

/** The condition on a message `m` that is in Trash or Spam. */
const IN_BIN =
	"EXISTS (SELECT 1 FROM message_labels b WHERE b.message_seq = m.seq AND b.label_id IN ('SPAM', 'TRASH'))";

/** The migration of the mailbox for auto delete. `mail/mailbox.ts` appends it to its list. */
export const AUTO_DELETE_MIGRATION: string[] = [
	"ALTER TABLE messages ADD COLUMN binned_at INTEGER",
	// Nobody knows when the mail from before this column went to Trash or Spam. So its days start now.
	`UPDATE messages AS m SET binned_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE ${IN_BIN}`,
	"CREATE INDEX messages_binned ON messages (binned_at) WHERE binned_at IS NOT NULL",
	`CREATE TABLE blob_deletes (
		raw_key TEXT PRIMARY KEY,
		attempts INTEGER NOT NULL DEFAULT 0,
		next_attempt_at INTEGER NOT NULL
	) WITHOUT ROWID`,
];

/** The auto delete setting of a mailbox. `days` has a number for the mode `on` only. */
export interface AutoDeleteChoice {
	mode: AutoDeleteMode;
	days: number | null;
}

/** The saved setting. A value that does not parse follows the organization. */
export function readAutoDeleteChoice(saved: unknown): AutoDeleteChoice {
	const { mode, days } = (saved ?? {}) as { mode?: unknown; days?: unknown };
	const parsed = AutoDeleteMode.safeParse(mode);
	if (!parsed.success || parsed.data === "inherit") return { mode: "inherit", days: null };
	if (parsed.data === "off") return { mode: "off", days: null };
	const valid = Number.isInteger(days) && (days as number) >= 1 && (days as number) <= MAIL_LIMITS.autoDeleteMaxDays;
	return valid ? { mode: "on", days: days as number } : { mode: "inherit", days: null };
}

/** True when the choice of a mailbox counts. `eligible` is false for the own mailbox of an agent or a service account. */
export function canOverrideAutoDelete(org: MailOrgSettings["auto_delete"], eligible: boolean): boolean {
	return org.allow_override && eligible;
}

/** The days after which the mailbox erases mail in Trash and Spam, or null when it erases nothing. */
export function autoDeleteDays(
	choice: AutoDeleteChoice,
	org: MailOrgSettings["auto_delete"],
	eligible: boolean,
): number | null {
	if (canOverrideAutoDelete(org, eligible) && choice.mode !== "inherit") return choice.days;
	return org.enabled ? org.days : null;
}

/**
 * Brings `binned_at` of each message of a thread up to date with its labels, after a label change. A message that
 * was in Spam and goes to Trash keeps its time.
 */
export function markBinned(sql: SqlStorage, threadId: string, now: number): void {
	sql.exec(
		`UPDATE messages AS m SET binned_at = CASE WHEN binned_at IS NULL THEN ? END
		WHERE thread_id = ? AND (binned_at IS NULL) = ${IN_BIN}`,
		now,
		threadId,
	);
}

/** A raw key of a message in Trash or Spam, or null when no message is there. The key names the mailbox. */
export function binnedRawKey(sql: SqlStorage): string | null {
	const [row] = sql
		.exec<{ raw_key: string }>("SELECT raw_key FROM messages WHERE binned_at IS NOT NULL LIMIT 1")
		.toArray();
	return row?.raw_key ?? null;
}

/**
 * Erases at most `AUTO_DELETE_BATCH` messages that went to Trash or Spam at `cutoff` or before, and queues the
 * deletes of their raw objects. The caller runs it in a transaction. A sent message with a delivery that waits
 * stays until the delivery ends, because the delivery reads the raw object. Returns the number of messages.
 */
export function eraseBinned(sql: SqlStorage, cutoff: number, now: number): number {
	const due = sql
		.exec<{ seq: number; thread_id: string; raw_key: string }>(
			// The labels decide too: an erased message never comes back.
			`SELECT m.seq, m.thread_id, m.raw_key FROM messages m WHERE m.binned_at <= ? AND ${IN_BIN}
			AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.message_seq = m.seq) ORDER BY m.binned_at LIMIT ?`,
			cutoff,
			AUTO_DELETE_BATCH,
		)
		.toArray();
	for (const { seq, raw_key } of due) {
		// Each table with the key `message_seq` must be here: a later message can get the same `seq`.
		for (const table of ["message_labels", "message_refs", "delivery", "autolabel_outbox", "signin_code_outbox"]) {
			sql.exec(`DELETE FROM ${table} WHERE message_seq = ?`, seq);
		}
		sql.exec("DELETE FROM messages_fts WHERE rowid = ?", seq);
		sql.exec("DELETE FROM messages WHERE seq = ?", seq);
		sql.exec("INSERT OR REPLACE INTO blob_deletes (raw_key, next_attempt_at) VALUES (?, ?)", raw_key, now);
	}
	for (const threadId of new Set(due.map((row) => row.thread_id))) {
		sql.exec(
			"DELETE FROM threads WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM messages WHERE thread_id = ?1)",
			threadId,
		);
		sql.exec(
			"UPDATE threads SET last_message_at = (SELECT MAX(internal_date) FROM messages WHERE thread_id = ?1) WHERE id = ?1",
			threadId,
		);
	}
	return due.length;
}

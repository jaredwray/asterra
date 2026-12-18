// The limits of the saved data of offline mode. They are the values of the first version: the proposal of open
// question 16 in `apps/client/README.md`. The decision is still open, so they are in this one place.

const MINUTE_MS = 60_000;

export const OFFLINE_LIMITS = {
	/** The read-ahead keeps the inbox threads of this many days. */
	mailDays: 30,
	/** The read-ahead keeps at most this many inbox threads of one mailbox. */
	mailThreadsPerMailbox: 500,
	/** The read-ahead reads at most this many mailboxes: the own mailbox first. */
	mailboxes: 10,
	/** One run of the read-ahead reads at most this many threads of one mailbox. The next run continues. */
	mailThreadReadsPerRun: 100,
	/** The read-ahead keeps the messages of this many rooms, the newest rooms first. */
	chatRooms: 20,
	/** The read-ahead keeps at most this many of the newest messages of a room. */
	chatMessagesPerRoom: 100,
	/** The read-ahead keeps the calendar from this many weeks back. */
	calendarWeeksBack: 4,
	/** The read-ahead keeps the calendar to this many weeks ahead. */
	calendarWeeksAhead: 12,
	/** The total size of the saved answers. Over it, the oldest answers go first. */
	totalBytes: 200 * 1024 * 1024,
	/** An answer that the app did not save again in this many days goes. */
	recordDays: 30,
	/** The read-ahead reads a mailbox again at most one time in this time. A visible window syncs at this interval. */
	syncIntervalMs: 5 * MINUTE_MS,
} as const;

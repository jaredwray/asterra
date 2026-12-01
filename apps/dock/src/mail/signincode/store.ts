import { MAIL_LIMITS } from "@asterra/contracts";

/**
 * The storage of sign-in codes in the mailbox: the code of a message, and the outbox of the messages that
 * wait for the model. The migration is one entry of `MIGRATIONS` in `mailbox.ts`.
 */
export const SIGNIN_CODE_MIGRATION: string[] = [
	// The code that the rules or the model found in the message. It is text that the body already holds.
	"ALTER TABLE messages ADD COLUMN signin_code TEXT",
	`CREATE TABLE signin_code_outbox (
		message_seq INTEGER PRIMARY KEY,
		sends INTEGER NOT NULL DEFAULT 0,
		next_attempt_at INTEGER NOT NULL
	)`,
	"CREATE INDEX signin_code_outbox_due ON signin_code_outbox (next_attempt_at)",
];

/** The meta key that is "1" when the members of the mailbox turned on the copy button for sign-in codes. */
export const SIGNIN_CODES_ENABLED_KEY = "signin_codes_enabled";
/** A code shows in the list for this time after the message arrived. A sign-in code is short-lived. */
export const SIGNIN_CODE_TTL_MS = MAIL_LIMITS.signinCodeMinutes * 60 * 1000;
/** The sends of one message to the queue. A send that gets no result is repeated after `SIGNIN_RESEND_MS`. */
export const SIGNIN_MAX_SENDS = 2;
export const SIGNIN_RESEND_MS = 2 * 60 * 1000;
export const SIGNIN_BATCH = 25;

type Level = "debug" | "info" | "warn" | "error";

/**
 * Writes one structured JSON log line. Never pass message content, secrets or full addresses of
 * external people: logs leave the mailbox boundary.
 */
export function log(level: Level, msg: string, fields: Record<string, unknown> = {}): void {
	const line = JSON.stringify({ level, msg, ...fields });
	if (level === "error") console.error(line);
	else if (level === "warn") console.warn(line);
	else console.log(line);
}

/**
 * The audit record of a mutating operation, and of a read of mail in the mailbox of an agent by an
 * owner or an admin. Until the audit log in R2 exists, it goes to Workers Logs with `audit: true`, so
 * it can be found and exported.
 */
export function audit(fields: {
	op: string;
	actor: string;
	actorKind: string;
	credential: string;
	target?: string;
	/** The mailbox of a mail operation, when it is not the own mailbox of the actor. */
	mailbox?: string;
	/** The drive of a Drive, Docs or Sheets operation, when it is not the own drive of the actor. */
	space?: string;
	/** The calendar of a Calendar operation, when it is not the own calendar of the actor. */
	calendar?: string;
	/** The owner of a webhook endpoint, when a person who manages that agent changed or deleted the endpoint. */
	owner?: string;
	result: "ok" | "denied" | "error";
	requestId?: string;
	code?: string;
	/** The outbound mode in force. A policy change records the mode after the change. */
	outboundMode?: string;
	/** The outbound mode that a policy write replaced. */
	previousOutboundMode?: string;
	/** The number of allowlist entries after a policy change. The entries stay out of the log. */
	allowlistSize?: number;
	/** The number of external recipients of an agent send. The addresses stay out of the log. */
	externalRecipients?: number;
	/** The number of changes of a live editor after its last line. */
	changes?: number;
	/** The number of versions of a doc or a sheet that a delete removed. */
	versions?: number;
}): void {
	log("info", "audit", { audit: true, ...fields });
}

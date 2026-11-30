/** The longest address that SMTP accepts (RFC 5321, path of 256 characters less the angle brackets). */
export const MAX_EMAIL_LENGTH = 254;

/**
 * Returns the address, trimmed and in lower case, or null when it is not a plausible address. The check is
 * strict enough to stop typing errors and junk. The confirmation mail is the real check.
 */
export function normalizeEmail(input: unknown): string | null {
	if (typeof input !== "string") return null;
	const email = input.trim().toLowerCase();
	if (email.length === 0 || email.length > MAX_EMAIL_LENGTH) return null;
	// No space, no control character, no angle bracket, no quote, no comma: one plain address only.
	if (/[\s\p{Cc}<>"',;\\()[\]]/u.test(email)) return null;
	const at = email.indexOf("@");
	if (at < 1 || at !== email.lastIndexOf("@")) return null;
	const local = email.slice(0, at);
	const domain = email.slice(at + 1);
	if (local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return null;
	const labels = domain.split(".");
	if (labels.length < 2) return null;
	for (const label of labels) {
		if (!/^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u.test(label)) return null;
	}
	const tld = labels.at(-1) ?? "";
	if (tld.length < 2 || /^\d+$/.test(tld)) return null;
	return email;
}

/** Parses "Name <address>" or a bare address into the sender of the send_email binding. */
export function parseSender(from: string): { name: string; email: string } {
	const match = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(from);
	if (match?.[2]) return { name: match[1] ?? "", email: match[2].trim() };
	return { name: "", email: from.trim() };
}

/**
 * The name of the honeypot field of the form. Browsers fill fields with a usual name, such as "company", from
 * the saved data of a person. This name is not one of them.
 */
export const HONEYPOT_FIELD = "topic";

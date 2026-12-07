// `/.well-known/security.txt` (RFC 9116): where a person reports a vulnerability.

/** The security policy of Asterra. A report about the software goes to the project, for each instance. */
const SECURITY_POLICY_URL = "https://github.com/jaredwray/asterra/security/policy";

/** The file is good for this number of days. RFC 9116 recommends less than one year. */
const EXPIRES_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The text of the file for the instance at `origin`. `Expires` is `EXPIRES_DAYS` after the start of the UTC day
 * of `now`: the Worker makes the file for each request, so the data in it is always current.
 */
export function securityTxt(origin: string, now: number): string {
	const expires = new Date(Math.floor(now / DAY_MS) * DAY_MS + EXPIRES_DAYS * DAY_MS);
	return [
		"# This site runs Asterra. Report a vulnerability in Asterra to the project.",
		`Contact: ${SECURITY_POLICY_URL}`,
		`Expires: ${expires.toISOString()}`,
		"Preferred-Languages: en",
		`Canonical: ${origin}/.well-known/security.txt`,
		"",
	].join("\n");
}

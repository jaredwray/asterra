import { bodyForPrompt, oneLine, QUOTE_START } from "../autolabel/prompt.ts";
import { hasReplyPrefix } from "../threading.ts";

/** The candidates that one message can have. The prompt offers each one as a key. */
export const MAX_CANDIDATES = 5;

/**
 * Words that tell that a line is about a code that a person types to sign in: a sign-in phrase, or "code" and
 * "sign in", "log in" or "verify" on one line. Only these cues make a code sure. `SIGNIN_CUE_INTL` has the
 * same cues in more languages.
 */
const SIGNIN_CUE =
	/\b(?:verification|verify|security|sign[- ]?in|log[- ]?in|login|authentication|one[- ]time|single[- ]use|otp|2fa|mfa)\s+code\b|\b(?:otp|2fa|two[- ]factor|one[- ]time password)\b|\bcode\b.{0,40}\b(?:sign[- ]?in|log[- ]?in|verify)\b|\b(?:sign[- ]?in|log[- ]?in|verify)\b.{0,40}\bcode\b/i;

/**
 * Words of a code that can also be a promo code, a booking reference, a meeting passcode or a zip code. A
 * token on such a line is a candidate, and the model decides.
 */
const OTHER_CUE =
	/\b(?:confirmation|access)\s+code\b|\bpasscode\b|\bcode\s*(?:is\b|:)|\benter\s+(?:this|the(?:\s+following)?)\s+code\b|\byour\s+code\b/i;

// The cues in Spanish, Portuguese, French, Italian, German and Dutch. `\b` reads only ASCII letters, so these
// patterns find the start and the end of a word with Unicode letters.
const START = String.raw`(?<![\p{L}\p{N}_])`;
const END = String.raw`(?![\p{L}\p{N}_])`;
/** "Code" in each language. */
const CODE = String.raw`${START}(?:c[oó]digos?|codes?|codic[ei])${END}`;
/** Words for "verification", "security", "authentication", "sign-in session" and "single use". */
const PURPOSE = String.raw`${START}(?:verific\p{L}*|vérifi\p{L}*|seguridad|segurança|sécurité|sicurezza|auth?entific\p{L}*|auth?entica\p{L}*|inici\p{L}*\s+(?:de\s+)?sesi[oó]n|iniciar\s+sessão|connexion|un\s+solo\s+uso|uso\s+[uú]nico|usage\s+unique|monouso)${END}`;
/** The words of a code that can also be an access code, a confirmation code, a promo code or a zip code. */
const ACCESS = String.raw`(?:acceso|acesso|accesso|accès|confirmaci[oó]n|confirmação|confirmation|conferma)`;
const SIGNIN_CUE_INTL = new RegExp(
	[
		String.raw`${CODE}.{0,40}${PURPOSE}`,
		String.raw`${PURPOSE}.{0,40}${CODE}`,
		String.raw`${START}(?:bestätigungs|verifizierungs|sicherheits|einmal|anmelde|verificatie|beveiligings|inlog)code${END}`,
	].join("|"),
	"iu",
);
const OTHER_CUE_INTL = new RegExp(
	[
		String.raw`${CODE}\s*:`,
		String.raw`${START}(?:tu|su|seu|sua|votre|ton|il\s+tuo|il\s+suo|ihr|dein|uw|je)\s+${CODE}`,
		String.raw`${CODE}\s+(?:es|é|est|è|ist|lautet)${END}`,
		String.raw`${CODE}\s+(?:de|di|d['’])\s*${ACCESS}${END}`,
		String.raw`${START}zugangscode${END}`,
	].join("|"),
	"iu",
);

/**
 * Two groups of three digits, as `123 456` or `123-456`, or two groups of four, as `1234 5678` or `1234-5678`.
 * The value is the digits. A group after `)` is part of a phone number, as in `(02) 9876 5432`.
 */
const GROUPED = /(?<![\w$€£¥#.,/:+-]|\d[ -]|\)\s)(?:(\d{3})[ -](\d{3})|(\d{4})[ -](\d{4}))(?![\w%/:-]|[.,]\d|[ -]\d)/g;
/**
 * 4 to 8 digits that are not part of a longer number, an amount, a date, a time or a phone number. A prefix
 * of 1 to 3 uppercase letters and a hyphen, as in `G-482913`, can come before them. The value is the digits.
 */
const DIGITS = /(?:(?<![\w-])[A-Z]{1,3}-|(?<![\w$€£¥#.,/:+-]|\d[ -]))(\d{4,8})(?![\w%/:-]|[.,]\d|[ -]\d)/g;
/** 6 to 10 uppercase letters and digits, with at least one of each. */
const ALNUM = /(?<![\w#/-])(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)([A-Z0-9]{6,10})(?![\w/-])/g;
const YEAR = /^(?:19|20)\d\d$/;

export interface SigninCodeScan {
	/** The tokens that can be the code, at most `MAX_CANDIDATES`, the most likely first. Empty when there is no cue. */
	candidates: string[];
	/**
	 * The code when the rule is sure: one token on a line with a sign-in cue or next to one, or the one token of
	 * a message whose subject has a sign-in cue. Else null.
	 */
	final: string | null;
}

const NONE: SigninCodeScan = { candidates: [], final: null };

function tokensOf(line: string, cue: boolean): string[] {
	const found: { at: number; value: string }[] = [];
	const taken: [number, number][] = [];
	for (const match of line.matchAll(GROUPED)) {
		const first = match[1] ?? match[3] ?? "";
		const second = match[2] ?? match[4] ?? "";
		taken.push([match.index, match.index + match[0].length]);
		// `2024-2025` is a range of years.
		if (YEAR.test(first) && YEAR.test(second)) continue;
		found.push({ at: match.index, value: `${first}${second}` });
	}
	for (const pattern of [DIGITS, ALNUM]) {
		for (const match of line.matchAll(pattern)) {
			const start = match.index;
			const value = match[1] ?? "";
			if (taken.some(([from, to]) => start >= from && start < to)) continue;
			if (pattern === DIGITS && !cue && YEAR.test(value)) continue;
			found.push({ at: start, value });
			taken.push([start, start + match[0].length]);
		}
	}
	return found.sort((a, b) => a.at - b.at).map((token) => token.value);
}

/**
 * Finds the sign-in code of a message with rules only. It reads the text that the classifier reads: links
 * keep only their host, so a token in a link is never a candidate. A message with no cue has no candidate. A
 * reply or a forward has no candidate: a sign-in mail is never one. Each candidate is text of the message, so
 * a code that the model picks from them is always in the message.
 */
export function findSigninCode(subject: string, text: string): SigninCodeScan {
	if (hasReplyPrefix(subject)) return NONE;
	// The quoted history goes wherever it starts. `bodyForPrompt` keeps a quote that starts near the top, and an
	// old code in it must not show again.
	const quote = QUOTE_START.exec(text);
	const own = quote ? text.slice(0, quote.index) : text;
	// Empty lines go, so a code after a blank line is still next to its cue.
	const lines = [
		oneLine(subject, 300),
		...bodyForPrompt(own)
			.split("\n")
			.filter((line) => line.trim() !== ""),
	];
	const signin = lines.map((line) => SIGNIN_CUE.test(line) || SIGNIN_CUE_INTL.test(line));
	const cues = lines.map((line, index) => signin[index] === true || OTHER_CUE.test(line) || OTHER_CUE_INTL.test(line));
	if (!cues.some(Boolean)) return NONE;
	const tokens = lines.map((line, index) => tokensOf(line, cues[index] === true));
	// A cue line with no token of its own points to the line before or after it, as "Enter this code:" does.
	// The subject is a line of its own: the first line of the body is not next to it.
	const near = (index: number, kind: readonly boolean[]) => {
		const points = (at: number) => kind[at] === true && tokens[at]?.length === 0;
		return kind[index] === true || (index > 0 && points(index + 1)) || (index > 1 && points(index - 1));
	};
	const unique = (list: string[]) => [...new Set(list)];
	const sure = unique(tokens.flatMap((found, index) => (near(index, signin) ? found : [])));
	const likely = tokens.flatMap((found, index) => (near(index, cues) ? found : []));
	const candidates = unique([...sure, ...likely, ...tokens.flat()]).slice(0, MAX_CANDIDATES);
	if (candidates.length === 0) return NONE;
	// A code in a subject with a cue, and in the body again, is one candidate. A subject with a sign-in cue and
	// a body with one token (for example only the code) is sure too.
	const one = sure.length === 1 || (sure.length === 0 && signin[0] === true && candidates.length === 1);
	return { candidates, final: one ? (candidates[0] ?? null) : null };
}

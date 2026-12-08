import { bodyForPrompt, oneLine, QUOTE_START } from "../autolabel/prompt.ts";
import { hasReplyPrefix } from "../threading.ts";

/** The candidates that one message can have. The prompt offers each one as a key. */
export const MAX_CANDIDATES = 5;

/**
 * Words that tell that a line is about a code that a person types to sign in: a sign-in phrase, or "code" (or
 * "passcode") and "sign in", "log in" or "verify" on one line. Only these cues and `LIFE_CUE` make a code sure.
 * `SIGNIN_CUE_INTL` has the same cues in more languages.
 */
const SIGNIN_CUE =
	/\b(?:verification|verify|security|sign[- ]?in|log[- ]?in|login|authentication|one[- ]time|single[- ]use|otp|2fa|mfa)\s+code\b|\b(?:otp|2fa|two[- ]factor|one[- ]time password)\b|\b(?:two|2)[- ]step\s+(?:verification|authentication)\b|\b(?:pass)?code\b.{0,40}\b(?:sign[- ]?in|log[- ]?in|verify)\b|\b(?:sign[- ]?in|log[- ]?in|verify)\b.{0,40}\b(?:pass)?code\b/i;

/**
 * A line that names a code and gives it a life in minutes, as "Enter this code to create an API key. It expires
 * in 10 minutes." A person types such a code now, so the line is a sign-in cue. A mail that confirms an action
 * often has no sign-in word. This cue is in English only.
 */
const LIFE_CUE =
	/\b(?:pass)?codes?\b.{0,60}\b(?:expires?\s+(?:in|after)|valid\s+for(?:\s+the\s+next)?)\s+\d{1,2}\s+min(?:ute)?s?\b/i;
/**
 * Words of a sale. A promo code with a short life is not a sign-in code. A mail with one of these words on
 * any line has no `LIFE_CUE`: the sale word and the life are often on different lines.
 */
const SALE = /\b(?:promo(?:tion(?:al)?)?|discount|coupon|voucher|offer|sale|checkout)\b/i;

/**
 * Words of a code that can also be a promo code, a booking reference, a meeting passcode or a zip code. A
 * token on such a line is a candidate, and the model decides.
 */
const OTHER_CUE =
	/\b(?:confirmation|access)\s+code\b|\bpasscode\b|\bcode\s*(?:is\b|:)|\benter\s+(?:this|the(?:\s+following)?)\s+code\b|\byour\s+code\b/i;

// The cues in Spanish, Portuguese, French, Italian, German and Dutch. `\b` reads only ASCII letters, so these
// patterns find the start and the end of a word with Unicode letters. The lines are in NFC form.
const START = String.raw`(?<![\p{L}\p{N}_])`;
const END = String.raw`(?![\p{L}\p{N}_])`;
/** "Code" in each language. */
const CODE = `${START}(?:c[oó]digos?|codes?|codic[ei])${END}`;
/** "Code" in Spanish, Portuguese and Italian, and "clave". Only these can come directly before a purpose word. */
const CODE_ROMANCE = `${START}(?:c[oó]digos?|codic[ei]|clave)${END}`;
/** What a code is for, after "code" and a preposition, as in "código de verificación" or "code à usage unique". */
const PURPOSE = String.raw`(?:verifica\p{L}*|vérification|valida(?:ci[oó]n|ção|tion|zione)|convalida|seguridad|segurança|sécurité|sicurezza|auth?entica\p{L}*|authentification|login|connexion|inicio\s+de\s+sesi[oó]n|un\s+solo\s+uso|uso\s+[uú]nico|usage\s+unique|monouso)${END}`;
/** Verbs of a sign-in. Like "sign in" in English, they can be up to 40 characters from "code". */
const SIGNIN_VERB = String.raw`${START}(?:inici\p{L}*\s+(?:de\s+)?sesi[oó]n|iniciar\s+sessão|entrar\s+n[ao]\s+(?:sua\s+)?conta|fazer\s+login|(?:vous|te|se)\s+connecter|accedere?|anmelden|anzumelden|einloggen|einzuloggen|inloggen|in\s+te\s+loggen|aanmelden)${END}`;
/** The words of a code that can also be an access code or a booking confirmation. */
const ACCESS = `(?:acceso|acesso|accesso|accès|confirmaci[oó]n|confirmação|confirmation|conferma)`;
const SIGNIN_CUE_INTL = new RegExp(
	[
		String.raw`${CODE_ROMANCE}\s+(?:(?:de|di|da|do|para|per)\s+(?:la\s+|l['’])?|d['’]\s*)?${PURPOSE}`,
		// "code" is also English: "ZIP code verification" is not a sign-in cue. French needs the preposition.
		String.raw`${START}codes?\s+(?:(?:de|pour)\s+(?:la\s+|l['’])?|d['’]\s*|à\s+)${PURPOSE}`,
		String.raw`${CODE}\s+(?:zur|für\s+die)\s+(?:anmeldung|verifizierung|bestätigung)${END}`,
		String.raw`${START}eenmalige\s+code${END}`,
		`${CODE}.{0,40}${SIGNIN_VERB}`,
		`${SIGNIN_VERB}.{0,40}${CODE}`,
		`${START}(?:bestätigungs|bestaetigungs|verifizierungs|authentifizierungs|sicherheits|einmal|anmelde|login|verificatie|bevestigings|beveiligings|authenticatie|inlog|aanmeld)-?codes?${END}`,
	].join("|"),
	"iu",
);
const OTHER_CUE_INTL = new RegExp(
	[
		String.raw`${CODE}\s*:`,
		String.raw`${START}(?:tu|su|seu|sua|votre|ton|il\s+tuo|il\s+suo|ihr|dein|uw|je)\s+${CODE}`,
		String.raw`${CODE}\s+(?:es|é|est|è|ist|lautet)${END}`,
		String.raw`${CODE}\s+(?:de|di|d['’])\s*${ACCESS}${END}`,
		`${START}(?:zugangs|toegangs)code${END}`,
	].join("|"),
	"iu",
);

/** Reply and forward prefixes that `hasReplyPrefix` does not know: Portuguese, Italian and Dutch mail apps. */
const REPLY_PREFIX_INTL = /^[ \t]*(?:res|enc|i|rif|doorst)[ \t]{0,3}(?:\[\d{1,4}\][ \t]{0,3})?:/i;
/** The end of the line before a quote in Spanish, Portuguese, French and Italian, as "El … escribió:". */
const QUOTE_WROTE_INTL = /(?<![\p{L}\p{N}_])(?:escribió|escreveu|a\s+écrit|ha\s+scritto)\s*:$/iu;
/** The line before a quote in German and Dutch, as "Am … schrieb Acme:". It starts with "Am" or "Op". */
const QUOTE_ON_INTL = /^(?:am|op)\s/i;
const QUOTE_WRITES_INTL = /(?<![\p{L}\p{N}_])(?:schrieb|schreef)(?![\p{L}\p{N}_])/iu;
/** The header block of a quote in these languages, as "De: … / Enviado: …". */
const QUOTE_FROM_INTL = /^(?:de|von|da|van)\s?:\s/i;
const QUOTE_SENT_INTL = /^(?:enviad[oa](?:\s+em)?|envoyé|gesendet|inviato|verzonden)\s?:\s/i;

/**
 * Where a quote in one of these languages starts in `text`, or -1. It reads line by line, so a long body
 * cannot make it slow.
 */
function quoteStartIntl(text: string): number {
	const lines = text.split("\n");
	let at = 0;
	for (let index = 0; index < lines.length; index++) {
		const line = (lines[index] ?? "").trim();
		const wrote =
			QUOTE_WROTE_INTL.test(line) || (QUOTE_ON_INTL.test(line) && line.endsWith(":") && QUOTE_WRITES_INTL.test(line));
		if (line.length <= 400 && wrote) return at;
		if (QUOTE_FROM_INTL.test(line) && QUOTE_SENT_INTL.test((lines[index + 1] ?? "").trim())) return at;
		at += (lines[index] ?? "").length + 1;
	}
	return -1;
}

/**
 * Two groups of three digits, as `123 456` or `123-456`, or two groups of four, as `1234 5678` or `1234-5678`.
 * The value is the digits. A no-break space can separate the groups. Two groups of four after an area code,
 * as in `(02) 9876 5432`, are part of a phone number.
 */
const GROUPED =
	/(?<![\w$€£¥#.,/:+-]|\d[ \u00a0\u202f-])(?:(\d{3})[ \u00a0\u202f-](\d{3})|(?<!\(\d{1,4}\)\s?)(\d{4})[ \u00a0\u202f-](\d{4}))(?![\w%/:-]|[.,]\d|[ \u00a0\u202f-]\d)/g;
/**
 * 4 to 8 single digits with one space between them, as `0 5 5 3 2 2`: a code that the mail shows with wide
 * spaces. The value is the digits. A no-break space can separate the digits.
 */
const SPACED =
	/(?<![\w$€£¥#.,/:+-]|\d[ \u00a0\u202f-])\d(?:[ \u00a0\u202f]\d){3,7}(?![\w%/:-]|[.,]\d|[ \u00a0\u202f-]\d)/g;
/** Words of a phone call. Single digits with spaces on the line after them can be a phone number. */
const PHONE = /\b(?:call|phone|tel(?:ephone)?)\b/i;
/**
 * 4 to 8 digits that are not part of a longer number, an amount, a date, a time or a phone number. A prefix
 * of 1 to 3 uppercase letters and a hyphen, as in `G-482913`, can come before them. The value is the digits.
 * A `#` before the prefix makes a ticket or order number, as in `#REQ-778201`.
 */
const DIGITS =
	/(?:(?<![\w#-])[A-Z]{1,3}-|(?<![\w$€£¥#.,/:+-]|\d[ \u00a0\u202f-]))(\d{4,8})(?![\w%/:-]|[.,]\d|[ \u00a0\u202f-]\d)/g;
/** 6 to 10 uppercase letters and digits, with at least one of each. */
const ALNUM = /(?<![\w#/-])(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)([A-Z0-9]{6,10})(?![\w/-])/g;
/**
 * A code with lowercase letters or hyphens, as `mT9-x4Rq` or `AMBER-FALCON-27`: 1 to 5 groups of letters and
 * digits with a hyphen between them. `looksLikeCode` examines the shape. The value is the text as it is,
 * because such codes are case-sensitive.
 */
const LOOSE = /(?<![\w#/.@-])([A-Za-z0-9]+(?:-[A-Za-z0-9]+){0,4})(?![\w/@-]|[.,]\w)/g;
/** Two or more uppercase words with a hyphen between them, as `AMBER-FALCON`. */
const WORD_CODE = /^[A-Z]{3,}(?:-[A-Z]{3,})+$/;
const YEAR = /^(?:19|20)\d\d$/;
/** Words that tell that a code is old: a token in the same clause is not a candidate. */
const STALE =
	/\b(?:expired|no\s+longer\s+(?:valid|active|works?|be\s+used)|(?:previous|old|older|earlier|former)\s+(?:[\w-]+\s+)?codes?)\b/i;
/**
 * The end of a clause that gives a code directly: a colon, "is" in a language of the cues, or the word
 * "code" itself. Phone numbers, hours and document numbers are often two groups of four digits, so only such
 * a group can be sure.
 */
const GIVEN = /(?::|(?<![\p{L}\p{N}_])(?:is|es|é|est|è|ist|lautet)|c[oó]digos?|codes?|codic[ei])\s*$/iu;
/** The word "code" in a clause, also at the end of a compound word such as "Bestätigungscode". */
const NAMES_CODE = /(?:c[oó]digos?|codes?|codic[ei])(?![\p{L}\p{N}_])/iu;
/** The end of a sentence. */
const SENTENCE_END = /[.?!¿¡](?=\s|$)/g;

/**
 * True when the clause before a group gives it as the code: the clause names the code and ends with a colon,
 * "is" or "code". `before` is the text before the group, with the line before it when the group starts a line.
 */
function gives(before: string): boolean {
	const ends = [...before.matchAll(SENTENCE_END)];
	const clause = before.slice((ends.at(-1)?.index ?? -1) + 1);
	return NAMES_CODE.test(clause) && GIVEN.test(clause);
}

/** True for a loose token with the shape of a code: 6 to 24 characters, with a letter and a digit, or uppercase words. */
function looksLikeCode(value: string): boolean {
	if (value.length < 6 || value.length > 24 || !/[A-Za-z]/.test(value)) return false;
	return /\d/.test(value) || WORD_CODE.test(value);
}

/** The end of a clause: the end of a sentence, a semicolon or a comma. */
const CLAUSE_END = /[.?!¿¡;,](?=\s|$)/g;

/**
 * True when the clause of `line` around `at` tells that its code is old, as "Your previous code 118204 has
 * expired". Only the clause counts, so "Your new code is 482913; your previous code expired" keeps 482913.
 */
function stale(line: string, at: number): boolean {
	const ends = [...line.matchAll(CLAUSE_END)].map((end) => end.index);
	const from = (ends.filter((end) => end < at).at(-1) ?? -1) + 1;
	const to = ends.find((end) => end >= at) ?? line.length;
	return STALE.test(line.slice(from, to));
}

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

interface Token {
	at: number;
	value: string;
	/** A token that can be the code but is never sure: two groups of four digits that the cue does not give. */
	weak: boolean;
}

/**
 * The tokens of one line. `cue` is true for a line with a cue. `wide` is true for a line with a cue or next to
 * one: only such a line can have two groups of four digits. `previous` is the line before. `alone` is true
 * when the subject has a sign-in cue: then two groups of four digits that make the whole line are sure too.
 */
function tokensOf(line: string, cue: boolean, wide: boolean, previous: string, alone: boolean): Token[] {
	const found: Token[] = [];
	const taken: [number, number][] = [];
	for (const match of line.matchAll(GROUPED)) {
		const four = match[3] !== undefined;
		const first = match[1] ?? match[3] ?? "";
		const second = match[2] ?? match[4] ?? "";
		taken.push([match.index, match.index + match[0].length]);
		const whole = alone && line.trim() === match[0];
		// `2024-2025` is a range of years.
		if (four && ((!wide && !whole) || (YEAR.test(first) && YEAR.test(second)))) continue;
		const head = line.slice(0, match.index);
		const weak = four && !whole && !gives(head.trim() === "" ? `${previous} ${head}` : head);
		found.push({ at: match.index, value: `${first}${second}`, weak });
	}
	// Single digits with spaces are also a list, a scale or a page index. Such a group is a candidate only in the
	// two cases of a loose token: it is the whole line, or the clause before it gives it as the code. After a
	// line that tells to call, the group is never sure.
	for (const match of line.matchAll(SPACED)) {
		taken.push([match.index, match.index + match[0].length]);
		const whole = wide && line.trim() === match[0];
		if (!whole && !(cue && gives(line.slice(0, match.index)))) continue;
		found.push({ at: match.index, value: match[0].replace(/\D/g, ""), weak: PHONE.test(previous) });
	}
	for (const pattern of [DIGITS, ALNUM]) {
		for (const match of line.matchAll(pattern)) {
			const start = match.index;
			const value = match[1] ?? "";
			if (taken.some(([from, to]) => start >= from && start < to)) continue;
			if (pattern === DIGITS && !cue && YEAR.test(value)) continue;
			found.push({ at: start, value, weak: false });
			taken.push([start, start + match[0].length]);
		}
	}
	// A loose token is a candidate only when it is the whole line on or next to a cue line, or when the clause
	// before it on a cue line gives it as the code, as "Word code: AMBER-FALCON-27".
	for (const match of line.matchAll(LOOSE)) {
		const start = match.index;
		const value = match[1] ?? "";
		if (taken.some(([from, to]) => start < to && start + value.length > from) || !looksLikeCode(value)) continue;
		const whole = wide && line.trim() === value;
		if (!whole && !(cue && gives(line.slice(0, start)))) continue;
		found.push({ at: start, value, weak: false });
	}
	return found.filter((token) => !stale(line, token.at)).sort((a, b) => a.at - b.at);
}

/**
 * Finds the sign-in code of a message with rules only. It reads the text that the classifier reads: links
 * keep only their host, so a token in a link is never a candidate. A message with no cue has no candidate. A
 * reply or a forward has no candidate: a sign-in mail is never one. Each candidate is text of the message, so
 * a code that the model picks from them is always in the message.
 */
export function findSigninCode(subject: string, text: string): SigninCodeScan {
	if (hasReplyPrefix(subject) || REPLY_PREFIX_INTL.test(subject)) return NONE;
	// The quoted history goes wherever it starts. `bodyForPrompt` keeps a quote that starts near the top, and an
	// old code in it must not show again.
	const quote = QUOTE_START.exec(text);
	let own = (quote ? text.slice(0, quote.index) : text).normalize("NFC");
	const quoteIntl = quoteStartIntl(own);
	if (quoteIntl >= 0) own = own.slice(0, quoteIntl);
	// Empty lines go, so a code after a blank line is still next to its cue. NFC joins a letter and its accent.
	const lines = [
		oneLine(subject, 300),
		...bodyForPrompt(own)
			.split("\n")
			.filter((line) => line.trim() !== ""),
	].map((line) => line.normalize("NFC"));
	const sale = lines.some((line) => SALE.test(line));
	const signin = lines.map(
		(line) => SIGNIN_CUE.test(line) || SIGNIN_CUE_INTL.test(line) || (!sale && LIFE_CUE.test(line)),
	);
	const cues = lines.map((line, index) => signin[index] === true || OTHER_CUE.test(line) || OTHER_CUE_INTL.test(line));
	if (!cues.some(Boolean)) return NONE;
	// The subject is a line of its own: the first line of the body is not next to it.
	const nextTo = (index: number, kind: readonly boolean[], at: (other: number) => boolean) =>
		(index > 0 && kind[index + 1] === true && at(index + 1)) ||
		(index > 1 && kind[index - 1] === true && at(index - 1));
	const tokens = lines.map((line, index) =>
		tokensOf(
			line,
			cues[index] === true,
			cues[index] === true || nextTo(index, cues, () => true),
			index > 1 ? (lines[index - 1] ?? "") : "",
			index > 0 && signin[0] === true,
		),
	);
	// A cue line with no token of its own points to the line before or after it, as "Enter this code:" does.
	const near = (index: number, kind: readonly boolean[]) =>
		kind[index] === true || nextTo(index, kind, (at) => tokens[at]?.length === 0);
	const unique = (list: string[]) => [...new Set(list)];
	const values = (found: Token[]) => found.map((token) => token.value);
	const sure = unique(
		tokens.flatMap((found, index) => (near(index, signin) ? values(found.filter((token) => !token.weak)) : [])),
	);
	const likely = tokens.flatMap((found, index) => (near(index, cues) ? values(found) : []));
	const candidates = unique([...sure, ...likely, ...values(tokens.flat())]).slice(0, MAX_CANDIDATES);
	if (candidates.length === 0) return NONE;
	const weak = new Set(values(tokens.flat().filter((token) => token.weak)));
	// A code in a subject with a cue, and in the body again, is one candidate. A subject with a sign-in cue and
	// a body with one token (for example only the code) is sure too.
	const single = candidates.length === 1 && !weak.has(candidates[0] ?? "");
	const one = sure.length === 1 || (sure.length === 0 && signin[0] === true && single);
	return { candidates, final: one ? (candidates[0] ?? null) : null };
}

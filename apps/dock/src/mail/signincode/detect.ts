import { bodyForPrompt, oneLine } from "../autolabel/prompt.ts";

/** The candidates that one message can have. The prompt offers each one as a key. */
export const MAX_CANDIDATES = 5;

/**
 * Words that tell that a line is about a code that a person types to sign in or to confirm an action.
 * English only.
 */
const CUE =
	/\b(?:verification|verify|security|sign[- ]?in|log[- ]?in|login|authentication|confirmation|access|one[- ]time|single[- ]use|otp|2fa|mfa)\s+code\b|\b(?:otp|passcode|2fa|two[- ]factor|one[- ]time password)\b|\bcode\s*(?:is\b|:)|\benter\s+(?:this|the(?:\s+following)?)\s+code\b|\byour\s+code\b/i;

/** Two groups of three digits, as `123 456` or `123-456`. The value is the six digits. */
const GROUPED = /(?<![\w$€£¥#.,/:+-])(\d{3})[ -](\d{3})(?![\w%/:-]|[.,]\d|\s\d)/g;
/** 4 to 8 digits that are not part of a longer number, an amount, a date, a time or a phone number. */
const DIGITS = /(?<![\w$€£¥#.,/:+-])\d{4,8}(?![\w%/:-]|[.,]\d)/g;
/** 6 to 10 uppercase letters and digits, with at least one of each. */
const ALNUM = /(?<![\w#/-])(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)[A-Z0-9]{6,10}(?![\w/-])/g;
const YEAR = /^(?:19|20)\d\d$/;

export interface SigninCodeScan {
	/** The tokens that can be the code, at most `MAX_CANDIDATES`, the most likely first. Empty when there is no cue. */
	candidates: string[];
	/**
	 * The code when the rule is sure: one token on a line with a cue or next to one, or the one token of a
	 * message whose subject has a cue. Else null.
	 */
	final: string | null;
}

function tokensOf(line: string, cue: boolean): string[] {
	const found: { at: number; value: string }[] = [];
	const taken: [number, number][] = [];
	for (const match of line.matchAll(GROUPED)) {
		found.push({ at: match.index, value: `${match[1]}${match[2]}` });
		taken.push([match.index, match.index + match[0].length]);
	}
	for (const pattern of [DIGITS, ALNUM]) {
		for (const match of line.matchAll(pattern)) {
			const start = match.index;
			if (taken.some(([from, to]) => start >= from && start < to)) continue;
			if (pattern === DIGITS && !cue && YEAR.test(match[0])) continue;
			found.push({ at: start, value: match[0] });
		}
	}
	return found.sort((a, b) => a.at - b.at).map((token) => token.value);
}

/**
 * Finds the sign-in code of a message with rules only. It reads the text that the classifier reads: links
 * keep only their host, so a token in a link is never a candidate. A message with no cue has no candidate.
 * Each candidate is text of the message, so a code that the model picks from them is always in the message.
 */
export function findSigninCode(subject: string, text: string): SigninCodeScan {
	const subjectLine = oneLine(subject, 300);
	// Empty lines go, so a code after a blank line is still next to its cue.
	const lines = [
		subjectLine,
		...bodyForPrompt(text)
			.split("\n")
			.filter((line) => line.trim() !== ""),
	];
	const cues = lines.map((line) => CUE.test(line));
	if (!cues.some(Boolean)) return { candidates: [], final: null };
	const tokens = lines.map((line, index) => tokensOf(line, cues[index] === true));
	// A cue line with no token of its own points to the line before or after it, as "Enter this code:" does.
	const points = (index: number) => cues[index] === true && tokens[index]?.length === 0;
	const strong: string[] = [];
	const weak: string[] = [];
	tokens.forEach((found, index) => {
		// The subject is a line of its own: the first line of the body is not next to it.
		const near = cues[index] === true || (index > 0 && points(index + 1)) || (index > 1 && points(index - 1));
		for (const token of found) (near ? strong : weak).push(token);
	});
	const unique = (list: string[]) => [...new Set(list)];
	const strongUnique = unique(strong);
	const candidates = unique([...strongUnique, ...weak]).slice(0, MAX_CANDIDATES);
	if (candidates.length === 0) return { candidates: [], final: null };
	// A code in a subject with a cue, and in the body again, is one candidate. A subject with a cue and a body
	// with one token and no cue line (for example only the code) is sure too.
	const sure = strongUnique.length === 1 || (strongUnique.length === 0 && cues[0] === true && candidates.length === 1);
	const final = sure ? (candidates[0] ?? null) : null;
	return { candidates, final };
}

import { describe, expect, it } from "vitest";
import { findSigninCode } from "../src/mail/signincode/detect.ts";

// The rule stage of sign-in codes: it finds the tokens that can be a code, and it is sure only for a token on a
// line with a cue word, or next to one. The model picks from the candidates when the rules are not sure.

interface Case {
	name: string;
	subject: string;
	text: string;
	candidates: string[];
	final: string | null;
}

const CASES: Case[] = [
	{
		name: "a code after a cue on the same line",
		subject: "Your Acme account",
		text: "Hi Ada,\n\nYour verification code is: 482913\n\nIt expires in 10 minutes.",
		candidates: ["482913"],
		final: "482913",
	},
	{
		name: "a code on the line after the cue",
		subject: "Sign in to Acme",
		text: "Enter this code to sign in:\n\n  731 052\n\nIf you did not ask for it, ignore this email.",
		candidates: ["731052"],
		final: "731052",
	},
	{
		name: "a code in the subject and the body",
		subject: "482913 is your Acme login code",
		text: "Use 482913 to log in. It expires soon.",
		candidates: ["482913"],
		final: "482913",
	},
	{
		name: "a code alone in a body under a subject with a cue",
		subject: "Your one-time code",
		text: "Q7K2M9P4",
		candidates: ["Q7K2M9P4"],
		final: "Q7K2M9P4",
	},
	{
		name: "a footer year and an amount that are not candidates",
		subject: "Security code",
		text: "Your security code is 5531.\n\nYou paid $1,250.00 last month.\n\n© 2026 Acme Inc.",
		candidates: ["5531"],
		final: "5531",
	},
	{
		name: "a code next to a footer address: the address is a weak candidate",
		subject: "Confirm your email",
		text: "Your confirmation code: 902211\n\n\nAcme Inc, 1600 Main Street, Springfield 94043",
		candidates: ["902211", "1600", "94043"],
		final: "902211",
	},
	{
		name: "two tokens on the cue line: the model decides",
		subject: "Order 77812",
		text: "Your access code is 4410 for order 99231.",
		candidates: ["4410", "99231", "77812"],
		final: null,
	},
	{
		name: "a token in a link",
		subject: "Verify your device",
		text: "Your verification code is in the app.\nOpen https://acme.example/verify?code=123456 to continue.",
		candidates: [],
		final: null,
	},
	{
		name: "mail with no cue",
		subject: "Lunch on Friday",
		text: "Room 4512 at 12:30. Call 555-0199 if you are late.",
		candidates: [],
		final: null,
	},
	{
		name: "a phone number, a time and a date on a cue line",
		subject: "Your code",
		text: "Your code is coming. Call +1 555-0199 at 10:30 on 2026-12-01.",
		candidates: [],
		final: null,
	},
	{
		name: "an order number with #",
		subject: "Your confirmation code",
		text: "Your confirmation code is below.\nOrder #558812 shipped.\n\n  J4X9QZ\n",
		candidates: ["J4X9QZ"],
		final: "J4X9QZ",
	},
	{
		name: "a quoted earlier mail",
		subject: "Re: help",
		text: "I did not get it.\n\n> Your verification code is 112233",
		candidates: [],
		final: null,
	},
];

describe("findSigninCode", () => {
	it.each(CASES)("$name", ({ subject, text, candidates, final }) => {
		expect(findSigninCode(subject, text)).toEqual({ candidates, final });
	});

	it("offers at most five candidates", () => {
		const text = `Your login code is one of these: ${["1111", "2222", "3333", "4444", "5555", "6666", "7777"].join(" ")}`;
		expect(findSigninCode("Login", text).candidates).toEqual(["1111", "2222", "3333", "4444", "5555"]);
	});
});

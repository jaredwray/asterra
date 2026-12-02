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
		text: "Your verification code: 902211\n\n\nAcme Inc, 1600 Main Street, Springfield 94043",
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
		subject: "Your verification code",
		text: "Your verification code is below.\nOrder #558812 shipped.\n\n  J4X9QZ\n",
		candidates: ["J4X9QZ"],
		final: "J4X9QZ",
	},
	{
		name: "a code with a letter prefix: the value is the digits",
		subject: "Google",
		text: "G-482913 is your Google verification code.",
		candidates: ["482913"],
		final: "482913",
	},
	// A generic cue ("code is", "code:", "access code", "confirmation code", "passcode") gives candidates for the
	// model, never a sure code: promo codes, booking references, zip codes and meeting passcodes use the same words.
	{
		name: "a promo code",
		subject: "Summer sale",
		text: "Use promo code: SUMMER2024 at checkout.",
		candidates: ["SUMMER2024"],
		final: null,
	},
	{
		name: "a discount code",
		subject: "A gift for you",
		text: "Your discount code is SPRING25X.",
		candidates: ["SPRING25X"],
		final: null,
	},
	{
		name: "a booking reference",
		subject: "Your trip",
		text: "Booking confirmation code: K7XQ2P",
		candidates: ["K7XQ2P"],
		final: null,
	},
	{
		name: "a zip code",
		subject: "Delivery address",
		text: "Please confirm your zip code: 94103",
		candidates: ["94103"],
		final: null,
	},
	{
		name: "a meeting passcode",
		subject: "Invitation: Planning",
		text: "Join the meeting.\nAccess code: 493021",
		candidates: ["493021"],
		final: null,
	},
	{
		name: "the last part of a phone number on a sign-in line",
		subject: "Help",
		text: "My login code did not arrive. Call me at 415 555 1234 or 415-555-1234.",
		candidates: [],
		final: null,
	},
	{
		name: "two groups of four digits with a hyphen",
		subject: "Your Acme account",
		text: "Your verification code is 5508-2271.",
		candidates: ["55082271"],
		final: "55082271",
	},
	{
		name: "two groups of four digits with a space",
		subject: "Your Acme account",
		text: "Your login code: 5508 2271",
		candidates: ["55082271"],
		final: "55082271",
	},
	{
		name: "a card number, a range of years and a phone number with an area code on cue lines",
		subject: "Your code",
		text: "Your code is not 4111 1111 1111 1111.\nYour code is for 2024-2025.\nYour code: call (02) 9876 5432.",
		candidates: [],
		final: null,
	},
	// The cues in other languages follow the same two kinds: a sign-in cue makes a code sure, and a generic cue
	// gives candidates for the model.
	{
		name: "a Spanish verification code in two groups of four",
		subject: "Tu código de verificación de Solara",
		text: "Hola Jared,\n\nTu código de verificación es 5508-2271. Caduca en 5 minutos.\n\nSi no solicitaste este código, ignora este correo.\n\n— Equipo Solara",
		candidates: ["55082271"],
		final: "55082271",
	},
	{
		name: "a Portuguese sign-in code",
		subject: "Acme",
		text: "Use o código 482913 para iniciar sessão.",
		candidates: ["482913"],
		final: "482913",
	},
	{
		name: "a French security code",
		subject: "Acme",
		text: "Votre code de sécurité : 731052",
		candidates: ["731052"],
		final: "731052",
	},
	{
		name: "an Italian verification code on the line after the cue",
		subject: "Acme",
		text: "Inserisci il codice di verifica:\n\n  Q7K2M9",
		candidates: ["Q7K2M9"],
		final: "Q7K2M9",
	},
	{
		name: "a German compound cue word",
		subject: "Acme",
		text: "Ihr Bestätigungscode lautet 5531.",
		candidates: ["5531"],
		final: "5531",
	},
	{
		name: "a Dutch compound cue word",
		subject: "Acme",
		text: "Je verificatiecode is 902211.",
		candidates: ["902211"],
		final: "902211",
	},
	{
		name: "a Spanish discount code",
		subject: "Un regalo",
		text: "Tu código de descuento es VERANO25X.",
		candidates: ["VERANO25X"],
		final: null,
	},
	{
		name: "a Spanish zip code",
		subject: "Dirección de entrega",
		text: "Confirma tu código postal: 28013",
		candidates: ["28013"],
		final: null,
	},
	{
		name: "a French access code with a typographic apostrophe",
		subject: "Invitation : Réunion",
		text: "Code d’accès 493021",
		candidates: ["493021"],
		final: null,
	},
	{
		name: "a Spanish invoice with no cue",
		subject: "Tu factura de diciembre",
		text: "Pedido 558812 del 01/12/2026. Total: 1.250,00 €. Llámanos al 912 345 678.",
		candidates: [],
		final: null,
	},
	{
		name: "a reply about a login code",
		subject: "Re: login code",
		text: "Your login code is 482913.",
		candidates: [],
		final: null,
	},
	{
		name: "a short message over a quoted mail, with no reply prefix",
		subject: "Help",
		text: "I did not get it.\n\nOn Tuesday, Acme wrote:\nYour verification code is 112233",
		candidates: [],
		final: null,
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
		const text = `Your login code is one of these: ${["1111", "2222", "3333", "4444", "5555", "6666", "7777"].join(", ")}`;
		expect(findSigninCode("Login", text).candidates).toEqual(["1111", "2222", "3333", "4444", "5555"]);
	});
});

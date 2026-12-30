import { env } from "cloudflare:workers";
import { ApiError, PASSKEY_LIMITS } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import { base64UrlEncode } from "../src/platform/index.ts";
import {
	type Actor,
	api,
	callTool,
	cookieOf,
	createActor,
	ORIGIN,
	PASSWORD,
	racing,
	request,
	seedOrg,
	sessionApi,
	setupOwner,
	signIn,
	totpNow,
	withEnv,
} from "./helpers.ts";

const HOST = new URL(ORIGIN).hostname;
const encoder = new TextEncoder();

const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;
const ATTESTED = 0x40;

async function sha256(data: Uint8Array): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

function concat(...parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

/** An integer of DER: no zero bytes in front, but one when the first bit is 1. */
function derInteger(value: Uint8Array): Uint8Array {
	let start = 0;
	while (start < value.length - 1 && value[start] === 0) start++;
	const digits = value.subarray(start);
	const padded = (digits[0] as number) & 0x80 ? concat(new Uint8Array(1), digits) : digits;
	return concat(new Uint8Array([0x02, padded.length]), padded);
}

interface AnswerOptions {
	origin?: string;
	type?: string;
	host?: string;
	flags?: number;
	signCount?: number;
	crossOrigin?: boolean;
}

/** An authenticator in software. It makes one passkey, and signs as the WebAuthn standard tells. */
class Authenticator {
	readonly id = crypto.getRandomValues(new Uint8Array(32));
	readonly algorithm: -7 | -257;
	#keys: Promise<CryptoKeyPair>;

	constructor(algorithm: -7 | -257 = -7) {
		this.algorithm = algorithm;
		this.#keys = crypto.subtle.generateKey(
			algorithm === -7
				? { name: "ECDSA", namedCurve: "P-256" }
				: {
						name: "RSASSA-PKCS1-v1_5",
						hash: "SHA-256",
						modulusLength: 2048,
						publicExponent: new Uint8Array([1, 0, 1]),
					},
			true,
			["sign", "verify"],
		) as Promise<CryptoKeyPair>;
	}

	#clientData(challenge: string, type: string, options: AnswerOptions): Uint8Array {
		return encoder.encode(
			JSON.stringify({
				type: options.type ?? type,
				challenge,
				origin: options.origin ?? ORIGIN,
				crossOrigin: options.crossOrigin ?? false,
			}),
		);
	}

	async #header(flags: number, options: AnswerOptions): Promise<Uint8Array> {
		const counter = new Uint8Array(4);
		new DataView(counter.buffer).setUint32(0, options.signCount ?? 0);
		return concat(await sha256(encoder.encode(options.host ?? HOST)), new Uint8Array([flags]), counter);
	}

	async create(challenge: string, options: AnswerOptions = {}) {
		const { publicKey } = await this.#keys;
		const header = await this.#header(options.flags ?? USER_PRESENT | USER_VERIFIED | ATTESTED, options);
		const attested = concat(new Uint8Array(16), new Uint8Array([0, this.id.length]), this.id);
		return {
			credential_id: base64UrlEncode(this.id),
			client_data_json: base64UrlEncode(this.#clientData(challenge, "webauthn.create", options)),
			authenticator_data: base64UrlEncode(concat(header, attested)),
			public_key: base64UrlEncode(new Uint8Array((await crypto.subtle.exportKey("spki", publicKey)) as ArrayBuffer)),
			algorithm: this.algorithm as number,
		};
	}

	async get(challenge: string, userId: string | null, options: AnswerOptions = {}) {
		const { privateKey } = await this.#keys;
		const clientData = this.#clientData(challenge, "webauthn.get", options);
		const data = await this.#header(options.flags ?? USER_PRESENT | USER_VERIFIED, options);
		const signed = concat(data, await sha256(clientData));
		let signature = new Uint8Array(
			await crypto.subtle.sign(
				this.algorithm === -7 ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" },
				privateKey,
				signed,
			),
		);
		if (this.algorithm === -7) {
			const body = concat(derInteger(signature.subarray(0, 32)), derInteger(signature.subarray(32)));
			signature = concat(new Uint8Array([0x30, body.length]), body) as Uint8Array<ArrayBuffer>;
		}
		return {
			credential_id: base64UrlEncode(this.id),
			client_data_json: base64UrlEncode(clientData),
			authenticator_data: base64UrlEncode(data),
			signature: base64UrlEncode(signature),
			user_handle: userId === null ? null : base64UrlEncode(encoder.encode(userId)),
		};
	}
}

function post(path: string, body: unknown = {}, origin: string | null = ORIGIN) {
	return request(path, {
		method: "POST",
		headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
		body: JSON.stringify(body),
	});
}

async function signInChallenge(): Promise<string> {
	return ((await (await post("/auth/passkey/options")).json()) as { challenge: string }).challenge;
}

/** Signs in with the passkey, as the web app does. */
async function useKey(key: Authenticator, userId: string | null, options: AnswerOptions = {}): Promise<Response> {
	return post("/auth/passkey", await key.get(await signInChallenge(), userId, options));
}

async function addKey(call: Actor["call"], name = "Laptop", key = new Authenticator()) {
	const { challenge } = await call("account.create_passkey_options");
	const { passkey } = await call("account.add_passkey", { name, ...(await key.create(challenge)) });
	return { key, passkey };
}

async function denied(promise: Promise<unknown>): Promise<string> {
	const error = await promise.then(
		() => null,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(ApiError);
	return (error as ApiError).code;
}

async function statusOf(cookie: string): Promise<number> {
	return (await request("/api/v1/account", { headers: { cookie } })).status;
}

describe("sign-in with a passkey", () => {
	it.each([-7, -257] as const)("signs a person in with no password and no code (algorithm %i)", async (algorithm) => {
		const { ada } = await seedOrg();
		const { key } = await addKey(ada.call, "Laptop", new Authenticator(algorithm));
		// Two-step verification is for the password. The passkey checks the person itself.
		const { secret } = await ada.call("account.create_totp_secret");
		await ada.call("account.enable_totp", { code: await totpNow(secret) });
		const res = await useKey(key, ada.id);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ status: "signed_in" });
		const whoami = await sessionApi(cookieOf(res))("account.whoami");
		expect(whoami).toMatchObject({ principal: { id: ada.id }, credential: "session", missing_scopes: [] });
		expect((await ada.call("account.list_passkeys")).passkeys[0]?.last_used_at).not.toBeNull();
		// An authenticator can leave out the user handle.
		expect((await useKey(key, null)).status).toBe(200);
	});

	it("takes each challenge one time, until its end", async () => {
		const owner = await setupOwner();
		const { key } = await addKey(owner.call);
		const answer = await key.get(await signInChallenge(), owner.id);
		expect((await post("/auth/passkey", answer)).status).toBe(200);
		expect((await post("/auth/passkey", answer)).status).toBe(401);
		const late = await key.get(await signInChallenge(), owner.id);
		await env.DIRECTORY.prepare("UPDATE passkey_challenges SET expires_at = '2026-01-01T00:00:00.000Z'").run();
		expect((await post("/auth/passkey", late)).status).toBe(401);
		// A challenge that the server did not make, and one that is for a new passkey.
		expect((await post("/auth/passkey", await key.get("made-up", owner.id))).status).toBe(401);
		const { challenge } = await owner.call("account.create_passkey_options");
		expect((await post("/auth/passkey", await key.get(challenge, owner.id))).status).toBe(401);
	});

	it("gives the same 401 for each answer that does not pass", async () => {
		const { owner, ada } = await seedOrg();
		const { key } = await addKey(ada.call);
		const refused: Response[] = [
			await useKey(key, ada.id, { origin: "https://evil.example" }),
			await useKey(key, ada.id, { host: "evil.example" }),
			await useKey(key, ada.id, { type: "webauthn.create" }),
			await useKey(key, ada.id, { crossOrigin: true }),
			// Without the check of the person, the passkey is one factor only.
			await useKey(key, ada.id, { flags: USER_PRESENT }),
			await useKey(key, ada.id, { flags: USER_VERIFIED }),
			await useKey(key, owner.id),
			await useKey(new Authenticator(), ada.id),
		];
		const good = await key.get(await signInChallenge(), ada.id);
		const other = new Authenticator();
		const forged = await other.get(await signInChallenge(), ada.id);
		refused.push(await post("/auth/passkey", { ...forged, credential_id: good.credential_id }));
		refused.push(await post("/auth/passkey", { ...good, signature: "AAAA" }));
		const details = await Promise.all(
			refused.map(async (res) => {
				expect(res.status).toBe(401);
				expect(res.headers.get("set-cookie")).toBeNull();
				return ((await res.json()) as { detail: string }).detail;
			}),
		);
		expect(new Set(details).size).toBe(1);
		expect((await post("/auth/passkey", good, "https://evil.example")).status).toBe(403);
		expect((await post("/auth/passkey/options", {}, null)).status).toBe(403);
	});

	it("refuses a counter that does not go up, which tells of a copy of the authenticator", async () => {
		const owner = await setupOwner();
		const { key } = await addKey(owner.call);
		expect((await useKey(key, owner.id, { signCount: 5 })).status).toBe(200);
		expect((await useKey(key, owner.id, { signCount: 5 })).status).toBe(401);
		expect((await useKey(key, owner.id, { signCount: 0 })).status).toBe(401);
		expect((await useKey(key, owner.id, { signCount: 6 })).status).toBe(200);
	});

	it("works while wrong passwords lock the sign-in, and stops with an archive and a delete", async () => {
		const owner = await setupOwner();
		const ada = await createActor(owner, {
			kind: "human",
			display_name: "Ada",
			address: "ada@dock.test",
			password: PASSWORD,
		});
		const { key } = await addKey(ada.call);
		const wrong = { address: ada.address, password: "wrong password" };
		await Promise.all(Array.from({ length: 10 }, () => post("/auth/session", wrong)));
		expect((await post("/auth/session", { ...wrong, password: PASSWORD })).status).toBe(401);
		expect((await useKey(key, ada.id)).status).toBe(200);
		await owner.call("directory.archive_principal", { principal_id: ada.id });
		expect((await useKey(key, ada.id)).status).toBe(401);
		await owner.call("directory.restore_principal", { principal_id: ada.id });
		expect((await useKey(key, ada.id)).status).toBe(200);
		await owner.call("directory.delete_principal", { principal_id: ada.id });
		expect((await useKey(key, ada.id)).status).toBe(401);
		expect(await env.DIRECTORY.prepare("SELECT COUNT(*) AS n FROM passkeys").first("n")).toBe(0);
	});

	it("makes no session when somebody removes the passkey during the sign-in", async () => {
		const owner = await setupOwner();
		const { key } = await addKey(owner.call);
		const answer = await key.get(await signInChallenge(), owner.id);
		const res = await withEnv(
			{ DIRECTORY: racing("DELETE FROM passkeys WHERE principal_id = ?", owner.id) },
			"/auth/passkey",
			{
				method: "POST",
				headers: { "content-type": "application/json", origin: ORIGIN },
				body: JSON.stringify(answer),
			},
		);
		expect(res.status).toBe(401);
		expect(await env.DIRECTORY.prepare("SELECT COUNT(*) AS n FROM sessions").first("n")).toBe(0);
	});
});

describe("a passkey as the second step after the password", () => {
	type Start = { status: string; passkey?: { challenge: string; rp_id: string; credential_ids: string[] } };

	async function withTotp(call: Actor["call"]): Promise<string> {
		const { secret } = await call("account.create_totp_secret");
		await call("account.enable_totp", { code: await totpNow(secret) });
		return secret;
	}

	const signInAs = (address: string, more: Record<string, unknown> = {}) =>
		post("/auth/session", { address, password: PASSWORD, ...more });

	/** The first step: the password. The result has the challenge for the second step. */
	async function start(address: string) {
		const res = await signInAs(address);
		expect(res.headers.get("set-cookie")).toBeNull();
		const body = (await res.json()) as Start;
		if (!body.passkey) throw new Error(`no passkey step: ${JSON.stringify(body)}`);
		return body.passkey;
	}

	it("offers the passkeys of the person, and signs in with one of them or with a code", async () => {
		const { owner, ada } = await seedOrg();
		await addKey(owner.call);
		const { key } = await addKey(ada.call);
		// Without two-step verification, the password alone signs in.
		expect(await (await signInAs(ada.address)).json()).toEqual({ status: "signed_in" });
		const secret = await withTotp(ada.call);
		const step = await start(ada.address);
		expect(step).toMatchObject({ rp_id: HOST, credential_ids: [base64UrlEncode(key.id)] });
		const answer = await key.get(step.challenge, ada.id);
		const res = await signInAs(ada.address, { passkey: answer });
		expect(await res.json()).toEqual({ status: "signed_in" });
		// The challenge works one time.
		expect((await signInAs(ada.address, { passkey: answer })).status).toBe(401);
		expect((await sessionApi(cookieOf(res))("account.whoami")).principal.id).toBe(ada.id);
		expect((await ada.call("account.list_passkeys")).passkeys[0]?.last_used_at).not.toBeNull();
		const code = await signInAs(ada.address, { totp_code: await totpNow(secret, 1) });
		expect(await code.json()).toEqual({ status: "signed_in" });
		// The passkeys of a person show only after the correct password.
		const wrong = await post("/auth/session", { address: ada.address, password: "wrong password" });
		expect(wrong.status).toBe(401);
		expect(await wrong.text()).not.toContain(base64UrlEncode(key.id));
	});

	// Each step counts as an attempt before its checks. If a success did not clear the count, the lock would stop a
	// person who always signs in with the passkey.
	it("clears the count of failed attempts", async () => {
		const owner = await setupOwner();
		const { key } = await addKey(owner.call);
		await withTotp(owner.call);
		const { challenge } = await start(owner.address);
		const failures = () => env.DIRECTORY.prepare("SELECT sign_in_failures FROM principals").first("sign_in_failures");
		expect(await failures()).toBe(1);
		const res = await signInAs(owner.address, { passkey: await key.get(challenge, owner.id) });
		expect(res.status).toBe(200);
		expect(await failures()).toBe(0);
	});

	it("refuses a passkey without the password, of a different person, or with a bad answer", async () => {
		const { owner, ada } = await seedOrg();
		const { key: owners } = await addKey(owner.call);
		const { key } = await addKey(ada.call);
		const secret = await withTotp(ada.call);
		const answer = async (from: Authenticator, id: string, options: AnswerOptions = {}) =>
			from.get((await start(ada.address)).challenge, id, options);
		const good = await answer(key, ada.id);
		const refused = [
			await post("/auth/session", { address: ada.address, password: "wrong password", passkey: good }),
			await signInAs(ada.address, { passkey: await answer(owners, owner.id) }),
			await signInAs(ada.address, { passkey: await answer(key, ada.id, { flags: USER_PRESENT }) }),
			await signInAs(ada.address, { passkey: await answer(key, ada.id, { origin: "https://evil.example" }) }),
			await signInAs(ada.address, { passkey: { ...(await answer(key, ada.id)), signature: "AAAA" } }),
		];
		for (const res of refused) {
			expect(res.status).toBe(401);
			expect(res.headers.get("set-cookie")).toBeNull();
		}
		const both = await signInAs(ada.address, { passkey: good, totp_code: await totpNow(secret, 1) });
		expect(both.status).toBe(400);
	});

	// The second step with a passkey does not need the TOTP secret, so a lost ENCRYPTION_KEY locks nobody with a passkey out.
	it("signs in while the sealed TOTP secret does not open", async () => {
		const owner = await setupOwner();
		const { key } = await addKey(owner.call);
		const secret = await withTotp(owner.call);
		const { challenge } = await start(owner.address);
		const secondStep = (body: Record<string, unknown>) =>
			withEnv({ ENCRYPTION_KEY: "a-different-encryption-key-0123456789" }, "/auth/session", {
				method: "POST",
				headers: { "content-type": "application/json", origin: ORIGIN },
				body: JSON.stringify({ address: owner.address, password: PASSWORD, ...body }),
			});
		expect((await secondStep({ totp_code: await totpNow(secret, 1) })).status).toBe(401);
		const res = await secondStep({ passkey: await key.get(challenge, owner.id) });
		expect(await res.json()).toEqual({ status: "signed_in" });
	});

	it.each([
		{ race: "the password changed", change: "UPDATE principals SET password_hash = 'changed' WHERE id = ?" },
		{ race: "somebody removed the passkey", change: "DELETE FROM passkeys WHERE principal_id = ?" },
	])("makes no session when $race during the check", async ({ change }) => {
		const owner = await setupOwner();
		const { key } = await addKey(owner.call);
		await withTotp(owner.call);
		const passkey = await key.get((await start(owner.address)).challenge, owner.id);
		const res = await withEnv({ DIRECTORY: racing(change, owner.id) }, "/auth/session", {
			method: "POST",
			headers: { "content-type": "application/json", origin: ORIGIN },
			body: JSON.stringify({ address: owner.address, password: PASSWORD, passkey }),
		});
		expect(res.status).toBe(401);
		expect(await env.DIRECTORY.prepare("SELECT COUNT(*) AS n FROM sessions").first("n")).toBe(0);
	});
});

describe("the passkeys of a person", () => {
	it.each([
		{ transports: ["usb", "nfc"], kind: "security_key" },
		{ transports: ["internal", "hybrid"], kind: "passkey" },
		// A phone that can also be a key on Bluetooth is not a physical key.
		{ transports: ["ble", "hybrid"], kind: "passkey" },
		{ transports: undefined, kind: "passkey" },
	])("shows a passkey with the transports $transports as $kind", async ({ transports, kind }) => {
		const owner = await setupOwner();
		const { challenge } = await owner.call("account.create_passkey_options");
		const answer = await new Authenticator().create(challenge);
		const { passkey } = await owner.call("account.add_passkey", { name: "Key", ...answer, transports });
		expect(passkey.kind).toBe(kind);
		expect((await owner.call("account.list_passkeys")).passkeys).toEqual([passkey]);
	});

	it("asks a browser session for the current password, and takes the answer from the same session only", async () => {
		const owner = await setupOwner();
		const here = sessionApi(await signIn(owner.address));
		const elsewhere = sessionApi(await signIn(owner.address));
		expect(await denied(here("account.create_passkey_options"))).toBe("forbidden");
		expect(await denied(here("account.create_passkey_options", { current_password: "a wrong one" }))).toBe("forbidden");
		const start = () => here("account.create_passkey_options", { current_password: PASSWORD });
		const options = await start();
		expect(options).toMatchObject({
			rp_id: HOST,
			user: { id: owner.id, name: owner.address },
			algorithms: [-7, -257],
			exclude_credential_ids: [],
		});
		const key = new Authenticator();
		const answer = await key.create(options.challenge);
		expect(await denied(elsewhere("account.add_passkey", { name: "Laptop", ...answer }))).toBe("invalid");
		expect(await denied(owner.call("account.add_passkey", { name: "Laptop", ...answer }))).toBe("invalid");
		const { passkey } = await here("account.add_passkey", { name: "Laptop", ...answer });
		expect(passkey).toMatchObject({ name: "Laptop", last_used_at: null });
		expect(await here("account.list_passkeys")).toEqual({ passkeys: [passkey] });
		// The challenge works one time, and an account cannot get the same passkey again.
		expect(await denied(here("account.add_passkey", { name: "Again", ...answer }))).toBe("invalid");
		const next = await start();
		expect(next.exclude_credential_ids).toEqual([answer.credential_id]);
		expect(await denied(here("account.add_passkey", { name: "Again", ...(await key.create(next.challenge)) }))).toBe(
			"conflict",
		);
	});

	it("refuses a new passkey that does not pass its checks", async () => {
		const owner = await setupOwner();
		const key = new Authenticator();
		const attempt = async (options: AnswerOptions, change: Record<string, unknown> = {}) => {
			const { challenge } = await owner.call("account.create_passkey_options");
			return denied(
				owner.call("account.add_passkey", { name: "Laptop", ...(await key.create(challenge, options)), ...change }),
			);
		};
		const good = await new Authenticator().create("x");
		expect(await attempt({ origin: "https://evil.example" })).toBe("invalid");
		expect(await attempt({ host: "evil.example" })).toBe("invalid");
		expect(await attempt({ type: "webauthn.get" })).toBe("invalid");
		expect(await attempt({ flags: USER_PRESENT | ATTESTED })).toBe("invalid");
		expect(await attempt({ flags: USER_PRESENT | USER_VERIFIED })).toBe("invalid");
		expect(await attempt({}, { credential_id: good.credential_id })).toBe("invalid");
		expect(await attempt({}, { public_key: "AAAA" })).toBe("invalid");
		expect(await attempt({}, { algorithm: -257 })).toBe("invalid");
		expect(await attempt({}, { algorithm: -8 })).toBe("invalid");
		expect((await owner.call("account.list_passkeys")).passkeys).toEqual([]);
	});

	it("keeps at most 20 passkeys for a person, also when the list fills after the start of one", async () => {
		const owner = await setupOwner();
		const started = await owner.call("account.create_passkey_options");
		const row = env.DIRECTORY.prepare(
			`INSERT INTO passkeys (id, principal_id, credential_id, public_key, algorithm, name, created_at)
			VALUES (?1, ?2, ?1, 'x', -7, 'Old', '2026-01-01T00:00:00.000Z')`,
		);
		await env.DIRECTORY.batch(
			Array.from({ length: PASSKEY_LIMITS.perPerson }, (_, index) => row.bind(`pky_${index}`, owner.id)),
		);
		expect(await denied(owner.call("account.create_passkey_options"))).toBe("conflict");
		const answer = await new Authenticator().create(started.challenge);
		expect(await denied(owner.call("account.add_passkey", { name: "One more", ...answer }))).toBe("conflict");
	});

	it("gives a passkey a new name, for the person only, through REST and MCP", async () => {
		const { owner, ada, bot } = await seedOrg();
		const { key, passkey } = await addKey(ada.call);
		const renamed = { ...passkey, name: "Work laptop" };
		const here = sessionApi(await signIn(ada.address));
		expect(await here("account.rename_passkey", { passkey_id: passkey.id, name: " Work laptop " })).toEqual({
			passkey: renamed,
		});
		expect((await ada.call("account.list_passkeys")).passkeys).toEqual([renamed]);
		expect((await useKey(key, ada.id)).status).toBe(200);
		// The owner can remove this passkey, but its name belongs to the person.
		const change = { passkey_id: passkey.id, name: "Mallory" };
		expect(await denied(owner.call("account.rename_passkey", change))).toBe("not_found");
		expect(await denied(bot.call("account.rename_passkey", change))).toBe("forbidden");
		const viaMcp = await callTool(ada.key, "account_rename_passkey", { passkey_id: passkey.id, name: "Phone" });
		expect(viaMcp.structuredContent).toMatchObject({ passkey: { id: passkey.id, name: "Phone" } });
		expect((await ada.call("account.list_passkeys")).passkeys[0]?.name).toBe("Phone");
	});

	it("removes a passkey, and ends the other sessions of the person", async () => {
		const owner = await setupOwner();
		const { key, passkey } = await addKey(owner.call);
		const here = await signIn(owner.address);
		const lost = cookieOf(await useKey(key, owner.id));
		expect(await statusOf(lost)).toBe(200);
		expect(await sessionApi(here)("account.remove_passkey", { passkey_id: passkey.id })).toEqual({ removed: true });
		expect(await statusOf(lost)).toBe(401);
		expect(await statusOf(here)).toBe(200);
		expect((await useKey(key, owner.id)).status).toBe(401);
		expect(await denied(owner.call("account.remove_passkey", { passkey_id: passkey.id }))).toBe("not_found");
	});

	it("lets admins list and remove the passkeys of others except the owner, and lets nobody add one for others", async () => {
		const { owner, ada, bot } = await seedOrg();
		const admin = await createActor(owner, {
			kind: "human",
			display_name: "Ann",
			address: "ann@dock.test",
			org_role: "admin",
			password: PASSWORD,
		});
		const owners = await addKey(owner.call);
		const adas = await addKey(ada.call, "Phone");
		expect(await admin.call("account.list_passkeys", { principal_id: ada.id })).toEqual({ passkeys: [adas.passkey] });
		expect(await denied(admin.call("account.list_passkeys", { principal_id: owner.id }))).toBe("forbidden");
		expect(await denied(admin.call("account.remove_passkey", { passkey_id: owners.passkey.id }))).toBe("forbidden");
		expect(await denied(ada.call("account.list_passkeys", { principal_id: admin.id }))).toBe("forbidden");
		expect(await denied(bot.call("account.list_passkeys"))).toBe("forbidden");
		expect(await denied(bot.call("account.create_passkey_options"))).toBe("forbidden");
		const { challenge } = await ada.call("account.create_passkey_options");
		const answer = await new Authenticator().create(challenge);
		expect(await denied(admin.call("account.add_passkey", { name: "Mine", ...answer }))).toBe("invalid");
		// MCP gives the same operation, with the same rules.
		const removed = await callTool(admin.key, "account_remove_passkey", { passkey_id: adas.passkey.id });
		expect(removed.structuredContent).toEqual({ removed: true });
		expect((await useKey(adas.key, ada.id)).status).toBe(401);
	});

	// A sign-in gives every human scope, so a narrow key must not choose how a person signs in.
	it("refuses a credential that does not hold every human scope", async () => {
		const owner = await setupOwner();
		const { passkey } = await addKey(owner.call);
		const { challenge } = await owner.call("account.create_passkey_options");
		const { api_key } = await owner.call("account.create_api_key", { label: "keys only", scopes: ["account.keys"] });
		const narrow = api(api_key.secret);
		expect(await denied(narrow("account.create_passkey_options"))).toBe("forbidden");
		const answer = await new Authenticator().create(challenge);
		expect(await denied(narrow("account.add_passkey", { name: "Mallory", ...answer }))).toBe("forbidden");
		expect(await denied(narrow("account.rename_passkey", { passkey_id: passkey.id, name: "Mallory" }))).toBe(
			"forbidden",
		);
		expect(await denied(narrow("account.remove_passkey", { passkey_id: passkey.id }))).toBe("forbidden");
	});

	it("adds no passkey from a session that a reset ended during the request", async () => {
		const owner = await setupOwner();
		const cookie = await signIn(owner.address);
		const { challenge } = await sessionApi(cookie)("account.create_passkey_options", { current_password: PASSWORD });
		const res = await withEnv(
			{ DIRECTORY: racing("DELETE FROM sessions WHERE principal_id = ?", owner.id, "INSERT INTO passkeys") },
			"/api/v1/account/passkeys",
			{
				method: "POST",
				headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
				body: JSON.stringify({ name: "Mallory", ...(await new Authenticator().create(challenge)) }),
			},
		);
		expect(res.status).toBe(409);
		expect((await owner.call("account.list_passkeys")).passkeys).toEqual([]);
	});

	it("ends no session when somebody else removed the passkey during the request", async () => {
		const owner = await setupOwner();
		const { passkey } = await addKey(owner.call);
		const [here, other] = [await signIn(owner.address), await signIn(owner.address)];
		const res = await withEnv(
			{ DIRECTORY: racing("DELETE FROM passkeys WHERE principal_id = ?", owner.id) },
			`/api/v1/account/passkeys/${passkey.id}/remove`,
			{ method: "POST", headers: { cookie: here, origin: ORIGIN, "content-type": "application/json" }, body: "{}" },
		);
		expect(res.status).toBe(409);
		expect(await statusOf(other)).toBe(200);
	});
});

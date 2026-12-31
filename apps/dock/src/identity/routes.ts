import {
	InviteAcceptInput,
	type InviteAcceptResult,
	InviteCheckInput,
	type InviteCheckResult,
	PASSKEY_LIMITS,
	PasskeySignInInput,
	type PasskeySignInOptions,
	SETUP_TOKEN_MIN_LENGTH,
	SetupInput,
	type SetupResult,
	type SetupStatus,
	type SetupVerifyResult,
	SIGN_IN_LOCK_MINUTES,
	SignInInput,
	type SignInResult,
} from "@asterra/contracts";
import type { Hono } from "hono";
import { z } from "zod";
import {
	audit,
	log,
	OperationError,
	type RequestIdVariables,
	readBodyText,
	sameSecret,
	sha256Hex,
} from "../platform/index.ts";
import { isSameOrigin, readCookie } from "./auth.ts";
import { acceptInvite, findInvite } from "./invites.ts";
import { principalOutput } from "./output.ts";
import { countPasskeyStart } from "./passkey-limit.ts";
import { listPasskeys, newChallenge, passkeyHost, signInWithPasskey } from "./passkeys.ts";
import { hashPassword } from "./password.ts";
import { endEventSockets } from "./principal.ts";
import { SESSION_COOKIE, sessionCookie } from "./sessions.ts";
import { prepareFreshDirectory } from "./setup.ts";
import { signInWithPassword } from "./signin.ts";
import {
	assertPrimaryAddress,
	createPrincipal,
	createSession,
	deleteSession,
	directoryIsEmpty,
	domainOf,
	type PrincipalRecord,
} from "./store.ts";

type AuthApp = Hono<{ Bindings: Env; Variables: RequestIdVariables }>;

/** Setup is on only while the SETUP_TOKEN secret is set and long enough to resist a guess. */
function setupTokenState(token: string | undefined): "missing" | "too_short" | "ready" {
	if (!token) return "missing";
	return token.length < SETUP_TOKEN_MIN_LENGTH ? "too_short" : "ready";
}

/** Checks operator credentials without a directory query. Returns true for a browser request. */
export function authorizeSetup(request: Request, env: Env): boolean {
	const token = env.SETUP_TOKEN;
	const state = setupTokenState(token);
	if (state === "missing")
		throw new OperationError("unavailable", "Setup is off. Set the SETUP_TOKEN Worker secret to turn it on.");
	if (state === "too_short")
		throw new OperationError(
			"unavailable",
			`Setup is off. The SETUP_TOKEN Worker secret must have at least ${SETUP_TOKEN_MIN_LENGTH} characters.`,
		);
	const fromBrowser = request.headers.has("origin");
	if (fromBrowser && !isSameOrigin(request))
		throw new OperationError("forbidden", "Run setup from the Asterra web app.");
	if (!sameSecret(request.headers.get("authorization") ?? "", `Bearer ${token}`))
		throw new OperationError("unauthenticated", "Send the setup token as a bearer token.");
	return fromBrowser;
}

/** The answer for an invite link that does not work. It does not tell why. */
const INVITE_GONE =
	"This invite link does not work. It was used, it expired, or an admin made a new link. Ask an admin for a new link.";

/** The bodies of these routes are small. A larger body is refused while it streams. */
const AUTH_BODY_BYTES = 4096;

async function jsonBody(request: Request): Promise<unknown> {
	const text = await readBodyText(request, AUTH_BODY_BYTES);
	try {
		return JSON.parse(text);
	} catch {
		throw new OperationError("invalid", "The body must be JSON.");
	}
}

/** The start of a sign-in with a passkey. The challenge names no person, and works one time. */
async function passkeySignInOptions(env: Env, origin: string): Promise<PasskeySignInOptions> {
	return {
		challenge: await newChallenge(env.DIRECTORY, null),
		rp_id: passkeyHost(origin),
		timeout_ms: PASSKEY_LIMITS.answerSeconds * 1000,
	};
}

/**
 * The `/auth/*` ceremonies. They are not operations: they create credentials. A human signs in with
 * their Asterra address, their password and, when they turned on two-step verification, a passkey or a TOTP code, or
 * with a passkey alone. A person without a password signs in the first time with an invite link and a new password.
 */
export function mountAuthRoutes(app: AuthApp): void {
	// A valid setup secret permits recovery without a query against an old directory schema.
	app.get("/auth/setup", async (c) => {
		const tokenState = setupTokenState(c.env.SETUP_TOKEN);
		const status: SetupStatus =
			tokenState === "ready"
				? {
						setup_needed: true,
						setup_token: tokenState,
						start_fresh_available: true,
					}
				: (await directoryIsEmpty(c.env.DIRECTORY))
					? {
							setup_needed: true,
							setup_token: setupTokenState(c.env.SETUP_TOKEN),
						}
					: { setup_needed: false };
		return c.json(status, 200, { "cache-control": "no-store" });
	});

	// Only a correct token gets the directory state. A failed query must not block a fresh start.
	app.post("/auth/setup/verify", async (c) => {
		authorizeSetup(c.req.raw, c.env);
		let directory: SetupVerifyResult["directory"];
		try {
			directory = (await directoryIsEmpty(c.env.DIRECTORY)) ? "empty" : "has_accounts";
		} catch (error) {
			directory = "unknown";
			log("warn", "setup verify could not query the directory", {
				requestId: c.var.requestId,
				err: error instanceof Error ? error.message : String(error),
			});
		}
		const result: SetupVerifyResult = { directory };
		return c.json(result, 200, { "cache-control": "no-store" });
	});

	// First-run setup: creates the owner, once, when the directory is empty. The operator sends the
	// SETUP_TOKEN Worker secret. Without that secret, or with a short one, setup is off. From the web
	// app (an Origin header of this origin), setup also signs the owner in. A request from another
	// origin gets 403. A request without an Origin header (curl) gets no session. Setup creates no API token.
	app.post("/auth/setup", async (c) => {
		const fromBrowser = authorizeSetup(c.req.raw, c.env);
		const parsed = SetupInput.safeParse(await jsonBody(c.req.raw));
		if (!parsed.success) throw new OperationError("invalid", z.prettifyError(parsed.error));
		const { display_name, address, password, mail_domain } = parsed.data;
		if (domainOf(address) !== mail_domain) {
			throw new OperationError("invalid", "The owner address must use the email domain from setup.");
		}
		assertPrimaryAddress(address);
		const passwordHash = await hashPassword(password);
		const reset = parsed.data.start_fresh ? await prepareFreshDirectory(c.env) : null;
		// Setup creates no API token. The owner signs in with the password and creates a token in the session.
		let created: { principal: PrincipalRecord } | null = null;
		try {
			created = await createPrincipal(
				c.env.DIRECTORY,
				{ kind: "human", display_name, address, org_role: "owner", sponsor_id: null, password_hash: passwordHash },
				{
					onlyIfEmpty: true,
					beforeCreate: reset?.statements ?? [],
					mailDomain: mail_domain,
				},
			);
		} finally {
			await reset?.finish(created !== null);
		}
		if (!created) throw new OperationError("conflict", "Setup already ran: the directory has an owner.");
		audit({
			op: parsed.data.start_fresh ? "auth.setup_fresh" : "auth.setup",
			actor: created.principal.id,
			actorKind: "human",
			credential: "setup_token",
			target: created.principal.id,
			result: "ok",
			requestId: c.var.requestId,
		});
		const headers: Record<string, string> = { "cache-control": "no-store" };
		if (fromBrowser) {
			// The owner exists now, so setup cannot run again. A failed session does not fail the request:
			// the owner signs in with the password.
			try {
				const session = await createSession(c.env.DIRECTORY, created.principal.id);
				headers["set-cookie"] = sessionCookie(session.token, session.maxAge);
				log("info", "session created", { principalId: created.principal.id, requestId: c.var.requestId });
			} catch (error) {
				log("error", "setup session failed; the owner signs in with the password", {
					principalId: created.principal.id,
					requestId: c.var.requestId,
					err: error instanceof Error ? (error.stack ?? error.message) : String(error),
				});
			}
		}
		const result: SetupResult = { principal: await principalOutput(c.env.DIRECTORY, created.principal) };
		return c.json(result, 201, headers);
	});

	// Sign-in: the address and the password, and a passkey or a TOTP code when the person turned on
	// two-step verification. Each refusal gets the same 401, so the answer does not tell which part is wrong, or if the
	// address has an account.
	app.post("/auth/session", async (c) => {
		if (!isSameOrigin(c.req.raw)) throw new OperationError("forbidden", "Sign in from the Asterra web app.");
		const parsed = SignInInput.safeParse(await jsonBody(c.req.raw));
		if (!parsed.success) throw new OperationError("invalid", z.prettifyError(parsed.error));
		const { origin } = new URL(c.req.url);
		const outcome = await signInWithPassword(c.env, parsed.data, origin);
		if (outcome.result === "refused") {
			log("info", "sign-in refused", {
				principalId: outcome.principalId,
				reason: outcome.reason,
				requestId: c.var.requestId,
			});
			throw new OperationError(
				"unauthenticated",
				`The address, the password, or the second step is not correct. After too many failed attempts, sign-in stops for ${SIGN_IN_LOCK_MINUTES} minutes.`,
			);
		}
		if (outcome.result === "totp_required") {
			// Only a correct password gets the ids of the passkeys. Each start counts toward the sign-in lock, so nobody can
			// fill the table with challenges here.
			const passkeys = await listPasskeys(c.env.DIRECTORY, outcome.principal.id);
			const result: SignInResult = { status: "totp_required" };
			if (passkeys.length > 0) {
				result.passkey = {
					...(await passkeySignInOptions(c.env, origin)),
					credential_ids: passkeys.map((passkey) => passkey.credential_id),
				};
			}
			return c.json(result, 200, { "cache-control": "no-store" });
		}
		audit({
			op: "auth.sign_in",
			actor: outcome.principal.id,
			actorKind: "human",
			credential: outcome.credential,
			target: outcome.principal.id,
			result: "ok",
			requestId: c.var.requestId,
		});
		const result: SignInResult = { status: "signed_in" };
		return c.json(result, 200, {
			"set-cookie": sessionCookie(outcome.session.token, outcome.session.maxAge),
			"cache-control": "no-store",
		});
	});

	// Sign-in with a passkey, in two steps: a challenge, then the answer of the authenticator. The passkey names the
	// person. Each refusal gets the same 401. The count comes before the challenge, so a refused start writes no row.
	app.post("/auth/passkey/options", async (c) => {
		if (!isSameOrigin(c.req.raw)) throw new OperationError("forbidden", "Sign in from the Asterra web app.");
		await countPasskeyStart(c.env, c.req.raw, c.var.requestId);
		const result = await passkeySignInOptions(c.env, new URL(c.req.url).origin);
		return c.json(result, 200, { "cache-control": "no-store" });
	});

	app.post("/auth/passkey", async (c) => {
		if (!isSameOrigin(c.req.raw)) throw new OperationError("forbidden", "Sign in from the Asterra web app.");
		const parsed = PasskeySignInInput.safeParse(await jsonBody(c.req.raw));
		if (!parsed.success) throw new OperationError("invalid", z.prettifyError(parsed.error));
		const outcome = await signInWithPasskey(c.env.DIRECTORY, parsed.data, new URL(c.req.url).origin);
		if (outcome.result === "refused") {
			log("info", "passkey sign-in refused", {
				principalId: outcome.principalId,
				reason: outcome.reason,
				requestId: c.var.requestId,
			});
			throw new OperationError(
				"unauthenticated",
				"This passkey or security key cannot sign in. Try again, or use your address and your password.",
			);
		}
		audit({
			op: "auth.sign_in",
			actor: outcome.principal.id,
			actorKind: "human",
			credential: "passkey",
			target: outcome.principal.id,
			result: "ok",
			requestId: c.var.requestId,
		});
		const result: SignInResult = { status: "signed_in" };
		return c.json(result, 200, {
			"set-cookie": sessionCookie(outcome.session.token, outcome.session.maxAge),
			"cache-control": "no-store",
		});
	});

	// An invite link: the page reads the person of the link, then sends the first password. The secret of the link
	// is in the body, never in a URL. An unknown, used, replaced or expired link gets the same 404.
	app.post("/auth/invite/check", async (c) => {
		if (!isSameOrigin(c.req.raw)) throw new OperationError("forbidden", "Open the invite link in the Asterra web app.");
		const parsed = InviteCheckInput.safeParse(await jsonBody(c.req.raw));
		if (!parsed.success) throw new OperationError("invalid", z.prettifyError(parsed.error));
		const invite = await findInvite(c.env.DIRECTORY, parsed.data.token);
		if (!invite) throw new OperationError("not_found", INVITE_GONE);
		const result: InviteCheckResult = {
			display_name: invite.principal.display_name,
			address: invite.principal.address,
			expires_at: invite.expiresAt,
		};
		return c.json(result, 200, { "cache-control": "no-store" });
	});

	// The person of the link sets the first password, and gets a session. The token works one time.
	app.post("/auth/invite/accept", async (c) => {
		if (!isSameOrigin(c.req.raw)) throw new OperationError("forbidden", "Open the invite link in the Asterra web app.");
		const parsed = InviteAcceptInput.safeParse(await jsonBody(c.req.raw));
		if (!parsed.success) throw new OperationError("invalid", z.prettifyError(parsed.error));
		// The lookup comes before the hash, so a link that does not work costs no password derivation.
		const invite = await findInvite(c.env.DIRECTORY, parsed.data.token);
		const session = invite
			? await acceptInvite(
					c.env.DIRECTORY,
					{ principalId: invite.principal.id, tokenHash: invite.tokenHash },
					await hashPassword(parsed.data.password),
				)
			: null;
		if (!invite || !session) {
			log("info", "invite refused", { principalId: invite?.principal.id ?? null, requestId: c.var.requestId });
			throw new OperationError("not_found", INVITE_GONE);
		}
		audit({
			op: "auth.accept_invite",
			actor: invite.principal.id,
			actorKind: "human",
			credential: "invite",
			target: invite.principal.id,
			result: "ok",
			requestId: c.var.requestId,
		});
		const result: InviteAcceptResult = { status: "signed_in" };
		return c.json(result, 200, {
			"set-cookie": sessionCookie(session.token, session.maxAge),
			"cache-control": "no-store",
		});
	});

	app.post("/auth/sign-out", async (c) => {
		if (!isSameOrigin(c.req.raw)) throw new OperationError("forbidden", "Sign out from the Asterra web app.");
		const token = readCookie(c.req.raw, SESSION_COOKIE);
		if (token) {
			const hash = await sha256Hex(token);
			const session = await c.env.DIRECTORY.prepare("SELECT principal_id FROM sessions WHERE token_hash = ?")
				.bind(hash)
				.first<{ principal_id: string }>();
			await deleteSession(c.env.DIRECTORY, token);
			// The events sockets of this session close at once, so each tab of the session learns of the sign-out.
			if (session) await endEventSockets(c.env, session.principal_id, { kind: "session", id: hash });
		}
		return c.body(null, 204, { "set-cookie": sessionCookie("", 0), "cache-control": "no-store" });
	});
}

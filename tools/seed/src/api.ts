// The connection from the seed to Asterra. The seed uses only the public surface: the setup ceremony,
// the sign-in of the web app, the OAuth flow of an MCP client, the REST operations of `@asterra/contracts`, and the
// local inbound mail endpoint of `wrangler dev`.
import {
	ApiError,
	createClient,
	type InputOf,
	type OperationName,
	type OutputOf,
	operations,
	type Scope,
	SetupInput,
	type SetupResult,
	SignInResult,
} from "@asterra/contracts";

/** The seed stopped before it changed anything, for a reason that the operator can correct. */
export class SeedStop extends Error {}

/** One raw message for one recipient, as an outside mail server delivers it. */
export interface Delivery {
	from: string;
	to: string;
	raw: string;
}

export interface SeedApi {
	/** `POST /auth/setup`: creates the owner. It fails with the code `conflict` if an owner exists. */
	setup(input: SetupInput): Promise<SetupResult>;
	/**
	 * Signs a person in with the address and the password, as the web app does, creates an API key with
	 * the given scopes in that session, and signs out. Setup creates no API key, so the seed gets the key of
	 * the owner here.
	 */
	ownKey(address: string, password: string, scopes: readonly Scope[]): Promise<string>;
	/**
	 * Connects an app as an agent with OAuth, as an MCP client does, and returns the access token. The holder of
	 * `approverKey` (the sponsor, an owner or an admin) approves the request. An agent has no API key, so this is
	 * how the seed acts as an agent. The token works for one hour, which is more than the seed needs.
	 */
	connectAgent(approverKey: string, agentId: string): Promise<string>;
	/** Calls one operation with the API key of a person or the OAuth access token of an agent. */
	call<N extends OperationName>(apiKey: string, name: N, input: InputOf<N>): Promise<OutputOf<N>>;
	/** Posts a raw message to the local inbound mail endpoint. */
	deliver(delivery: Delivery): Promise<void>;
}

const LOCAL_HOSTS = ["localhost", "127.0.0.1"];

/**
 * Returns the origin of a local Worker. The seed creates accounts with passwords that everybody
 * knows, so it refuses each host that is not this computer.
 */
export function localOrigin(url: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new SeedStop(`"${url}" is not a URL. Use a URL such as http://localhost:8787.`);
	}
	if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !LOCAL_HOSTS.includes(parsed.hostname)) {
		throw new SeedStop(
			`The seed refuses ${url}. It creates accounts with known passwords, so it runs only against localhost or 127.0.0.1.`,
		);
	}
	return parsed.origin;
}

const RETRIES = 2;

/** The redirect URI of the OAuth client of the seed. The seed reads the code from the redirect, so nothing listens. */
const SEED_REDIRECT = "http://127.0.0.1:33418/callback";

function base64Url(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("base64url");
}

async function jsonOrThrow(response: Response): Promise<Record<string, unknown>> {
	const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
	if (!response.ok) throw new ApiError(response.status, body);
	return body;
}

/** A retry is safe for a read, and for a change that has an idempotency key. */
function isRetrySafe(name: OperationName, input: object): boolean {
	return operations[name].http.method === "GET" || "idempotency_key" in input;
}

function isTransient(error: unknown): boolean {
	return !(error instanceof ApiError) || error.status >= 500;
}

export function createHttpApi(origin: string, setupToken: string): SeedApi {
	const clients = new Map<string, ReturnType<typeof createClient>>();
	function clientFor(apiKey: string) {
		let client = clients.get(apiKey);
		if (!client) {
			client = createClient({ baseUrl: origin, headers: () => ({ authorization: `Bearer ${apiKey}` }) });
			clients.set(apiKey, client);
		}
		return client;
	}

	return {
		async setup(input) {
			const response = await fetch(`${origin}/auth/setup`, {
				method: "POST",
				headers: { authorization: `Bearer ${setupToken}`, "content-type": "application/json" },
				body: JSON.stringify(SetupInput.parse(input)),
			});
			const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
			if (!response.ok) throw new ApiError(response.status, body);
			return body as SetupResult;
		},

		async ownKey(address, password, scopes) {
			// The sign-in route and a call with the session cookie need the Origin header of this origin. A
			// sign-in is safe to repeat, so a transient error gets the same retries as a read.
			let cookie = "";
			for (let attempt = 0; ; attempt++) {
				try {
					const response = await fetch(`${origin}/auth/session`, {
						method: "POST",
						headers: { origin, "content-type": "application/json" },
						body: JSON.stringify({ address, password }),
					});
					const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
					if (!response.ok) throw new ApiError(response.status, body);
					const result = SignInResult.safeParse(body);
					cookie = (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
					if (!result.success || result.data.status !== "signed_in" || !cookie) {
						throw new Error(`The sign-in of ${address} did not give a session.`);
					}
					break;
				} catch (error) {
					// A network error (TypeError from fetch) or a server error is transient. A refusal is not.
					const transient = error instanceof TypeError || (error instanceof ApiError && error.status >= 500);
					if (attempt >= RETRIES || !transient) throw error;
					await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
				}
			}
			const session = createClient({ baseUrl: origin, headers: () => ({ cookie, origin }) });
			const created = await session.call("account.create_api_key", { label: "Seed", scopes: [...scopes] });
			// The key exists, so the seed does not keep the session.
			await fetch(`${origin}/auth/sign-out`, { method: "POST", headers: { cookie, origin } });
			return created.api_key.secret;
		},

		async connectAgent(approverKey, agentId) {
			const registered = await jsonOrThrow(
				await fetch(`${origin}/oauth/register`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ client_name: "Asterra seed", redirect_uris: [SEED_REDIRECT] }),
				}),
			);
			const clientId = String(registered.client_id);
			const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
			const challenge = base64Url(
				new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
			);
			const params = new URLSearchParams({
				response_type: "code",
				client_id: clientId,
				redirect_uri: SEED_REDIRECT,
				code_challenge: challenge,
				code_challenge_method: "S256",
				state: "seed",
				resource: `${origin}/mcp`,
			});
			// The server sends the client to the page where a person approves the request: /connect/<request id>.
			const started = await fetch(`${origin}/oauth/authorize?${params}`, { redirect: "manual" });
			const location = started.headers.get("location") ?? "";
			if (started.status !== 302 || !location.startsWith("/connect/")) {
				throw new Error(`The OAuth request of the seed did not start: HTTP ${started.status}.`);
			}
			const approved = await this.call(approverKey, "oauth.approve_authorization", {
				request_id: location.slice("/connect/".length),
				agent_id: agentId,
			});
			const tokens = await jsonOrThrow(
				await fetch(`${origin}/oauth/token`, {
					method: "POST",
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({
						grant_type: "authorization_code",
						code: new URL(approved.redirect_to).searchParams.get("code") ?? "",
						code_verifier: verifier,
						client_id: clientId,
						redirect_uri: SEED_REDIRECT,
					}),
				}),
			);
			return String(tokens.access_token);
		},

		async call(apiKey, name, input) {
			// The server does the same check. This one names the operation, which helps to find a wrong body.
			const checked = operations[name].input.safeParse(input);
			if (!checked.success) throw new Error(`${name}: the seed made an invalid input: ${checked.error.message}`);
			const call = clientFor(apiKey).call as (name: OperationName, input: unknown) => Promise<unknown>;
			for (let attempt = 0; ; attempt++) {
				try {
					return (await call(name, input)) as OutputOf<typeof name>;
				} catch (error) {
					if (attempt >= RETRIES || !isRetrySafe(name, input) || !isTransient(error)) {
						if (error instanceof ApiError) error.message = `${name}: ${error.message}`;
						throw error;
					}
					await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
				}
			}
		},

		async deliver({ from, to, raw }) {
			const query = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
			const response = await fetch(`${origin}/cdn-cgi/local/email?${query}`, { method: "POST", body: raw });
			if (!response.ok) {
				throw new Error(
					`The local inbound mail endpoint returned HTTP ${response.status}. It exists only in wrangler dev.`,
				);
			}
		},
	};
}

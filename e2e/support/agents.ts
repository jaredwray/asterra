import { createHash, randomBytes } from "node:crypto";
import type { APIRequestContext, BrowserContext } from "@playwright/test";
import { expect } from "@playwright/test";
import { BASE_URL } from "./server.ts";

const JSON_HEADERS = { origin: BASE_URL, "content-type": "application/json" };

/** The redirect URI of the OAuth client of a test agent. The test reads the code from the redirect. */
const REDIRECT = "http://127.0.0.1:33418/callback";

/**
 * Connects an app as the agent with OAuth, as an MCP client does, and returns the access token. The admin, who
 * is the sponsor, approves the request in the session of the browser. An agent has no API key.
 */
export async function connectAgent(
	admin: BrowserContext,
	request: APIRequestContext,
	agentId: string,
): Promise<string> {
	const registered = await request.post("/oauth/register", {
		data: { client_name: "E2E client", redirect_uris: [REDIRECT] },
	});
	expect(registered.status(), "the OAuth client registers").toBe(201);
	const { client_id } = (await registered.json()) as { client_id: string };
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	const params = new URLSearchParams({
		response_type: "code",
		client_id,
		redirect_uri: REDIRECT,
		code_challenge: challenge,
		code_challenge_method: "S256",
		state: "e2e",
		resource: `${BASE_URL}/mcp`,
	});
	const started = await request.get(`/oauth/authorize?${params}`, { maxRedirects: 0 });
	expect(started.status(), "the OAuth request starts").toBe(302);
	const requestId = (started.headers().location ?? "").slice("/connect/".length);
	const approved = await admin.request.post(`/api/v1/oauth/authorizations/${requestId}/approve`, {
		headers: JSON_HEADERS,
		data: { agent_id: agentId },
	});
	expect(approved.ok(), `the approval: ${approved.status()} ${await approved.text()}`).toBe(true);
	const { redirect_to } = (await approved.json()) as { redirect_to: string };
	const exchanged = await request.post("/oauth/token", {
		form: {
			grant_type: "authorization_code",
			code: new URL(redirect_to).searchParams.get("code") ?? "",
			code_verifier: verifier,
			client_id,
			redirect_uri: REDIRECT,
		},
	});
	expect(exchanged.ok(), `the token exchange: ${exchanged.status()}`).toBe(true);
	return ((await exchanged.json()) as { access_token: string }).access_token;
}

/** An agent of the directory, and its REST calls. */
export interface Agent {
	id: string;
	/** Calls the REST API as the agent, with the access token of its OAuth connection. */
	get: (path: string) => ReturnType<APIRequestContext["get"]>;
	post: (path: string, data: unknown) => ReturnType<APIRequestContext["post"]>;
	/** Calls one MCP tool as the agent, and returns the result of the call. */
	callTool: (name: string, args: Record<string, unknown>) => Promise<McpToolResult>;
}

/** The result of one MCP tool call. */
export interface McpToolResult {
	isError?: boolean;
	content: { type: string; text: string }[];
	structuredContent?: Record<string, unknown>;
}

/** A new agent of the admin. The admin is its sponsor. Its memberships decide what it can do in a resource. */
export async function createAgent(admin: BrowserContext, request: APIRequestContext, name: string): Promise<Agent> {
	const local = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const response = await admin.request.post("/api/v1/directory/principals", {
		headers: JSON_HEADERS,
		data: { kind: "agent", display_name: name, address: `bot-${local}@example.com` },
	});
	expect(response.ok(), `the new agent ${name}: ${response.status()} ${await response.text()}`).toBe(true);
	const created = (await response.json()) as { principal: { id: string } };
	// The calls of the agent have no session cookie: only the access token.
	const token = await connectAgent(admin, request, created.principal.id);
	const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
	return {
		id: created.principal.id,
		get: (path) => request.get(path, { headers }),
		post: (path, data) => request.post(path, { headers, data }),
		callTool: async (name, args) => {
			const response = await request.post("/mcp", {
				headers: { ...headers, accept: "application/json, text/event-stream" },
				data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
			});
			expect(response.ok(), `MCP ${name}: ${response.status()}`).toBe(true);
			return ((await response.json()) as { result: McpToolResult }).result;
		},
	};
}

/** Deletes the agents of a test, as the admin that created them. */
export async function deleteAgents(admin: BrowserContext, ids: readonly string[]): Promise<void> {
	for (const id of ids) {
		await admin.request.delete(`/api/v1/directory/principals/${id}`, { headers: { origin: BASE_URL } });
	}
}

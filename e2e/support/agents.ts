import type { APIRequestContext, BrowserContext } from "@playwright/test";
import { expect } from "@playwright/test";
import { BASE_URL } from "./server.ts";

const JSON_HEADERS = { origin: BASE_URL, "content-type": "application/json" };

/** An agent of the directory, and its REST calls. */
export interface Agent {
	id: string;
	/** Calls the REST API as the agent, with an API token that the admin created. */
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

/**
 * A new agent of the admin. The admin is its sponsor, or the person of `sponsorId`. Its memberships decide what it
 * can do in a resource.
 */
export async function createAgent(
	admin: BrowserContext,
	request: APIRequestContext,
	name: string,
	sponsorId?: string,
): Promise<Agent> {
	const local = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	const response = await admin.request.post("/api/v1/directory/principals", {
		headers: JSON_HEADERS,
		data: {
			kind: "agent",
			display_name: name,
			address: `bot-${local}@example.com`,
			...(sponsorId ? { sponsor_id: sponsorId } : {}),
		},
	});
	expect(response.ok(), `the new agent ${name}: ${response.status()} ${await response.text()}`).toBe(true);
	const created = (await response.json()) as { principal: { id: string } };
	// A new agent gets no API token. The admin creates one, as the agent page does.
	const token = await admin.request.post("/api/v1/account/api-keys", {
		headers: JSON_HEADERS,
		data: { principal_id: created.principal.id, label: "Test token" },
	});
	expect(token.ok(), `the token of ${name}: ${token.status()} ${await token.text()}`).toBe(true);
	const { api_key } = (await token.json()) as { api_key: { secret: string } };
	// The calls of the agent have no session cookie: only the token.
	const headers = { authorization: `Bearer ${api_key.secret}`, "content-type": "application/json" };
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

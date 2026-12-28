// MCP tools: one tool for each operation of the registry.
import {
	callableWithItemGrant,
	canTargetSharedResource,
	disabledServiceOf,
	holdsOperationScopes,
	type Operation,
	type OperationName,
	operationList,
	RESOURCE_SCOPES,
	toolName,
	UNTRUSTED_NOTICE,
} from "@asterra/contracts";
import { z } from "zod";
import { type AuthContext, type CallContext, scopeCeiling } from "../identity/index.ts";
import { type HandlerMap, invokeOperation, OperationError } from "../platform/index.ts";

interface Tool {
	name: string;
	title: string;
	description: string;
	inputSchema: Record<string, unknown>;
	outputSchema: Record<string, unknown>;
	annotations: {
		title: string;
		readOnlyHint: boolean;
		destructiveHint: boolean;
		idempotentHint: boolean;
		openWorldHint: boolean;
	};
}

function jsonSchema(schema: z.ZodType, io: "input" | "output"): Record<string, unknown> {
	const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, { io, unrepresentable: "any" }) as Record<
		string,
		unknown
	>;
	// MCP needs an object schema at the root. A union of objects, such as the result of mail.send, has no type
	// there, so it gets one: each member is an object.
	return "type" in rest ? rest : { type: "object", ...rest };
}

// The operation of each tool name. The registry does not change at run time.
const OPERATIONS = new Map<string, Operation>(operationList.map((operation) => [toolName(operation), operation]));

// The tool of each operation, built at its first use in an isolate and then kept. The conversion of the two
// schemas of each operation to JSON Schema costs CPU time. At the start of the Worker, that time counts for
// the startup limit of Cloudflare, and each cold request pays it. Only `tools/list` needs these schemas.
const TOOLS = new Map<string, Tool>();

function toolOf(operation: Operation): Tool {
	const name = toolName(operation);
	let tool = TOOLS.get(name);
	if (!tool) {
		tool = {
			name,
			title: operation.summary,
			description: operation.description,
			inputSchema: jsonSchema(operation.input, "input"),
			outputSchema: jsonSchema(operation.output, "output"),
			annotations: {
				title: operation.summary,
				readOnlyHint: operation.annotations.readOnly,
				destructiveHint: operation.annotations.destructive,
				idempotentHint: operation.annotations.idempotent,
				openWorldHint: operation.annotations.openWorld,
			},
		};
		TOOLS.set(name, tool);
	}
	return tool;
}

/**
 * A tool is listed only when this credential can call it, so an agent never sees tools that would refuse it.
 * For an agent or a service account, a scope that a membership can give counts for a tool that can name a team
 * mailbox, a room or a shared drive: the membership decides the call (`canTargetSharedResource`). A grant on a
 * Drive item opens an item operation (`itemGrant`). The call itself still checks the scopes with its input.
 */
export function canCall(caller: AuthContext, operation: Operation): boolean {
	return holdsScopesFor(caller, operation) || callableWithItemGrant(operation, caller.kind);
}

/**
 * True when the credential holds the scopes of the operation, or when a membership can give them to an agent
 * (`canTargetSharedResource`). A grant on a Drive item (`itemGrant`) does not count: a resource kind lists and
 * watches the own data of the caller, and the resources of its memberships.
 */
export function holdsScopesFor(caller: AuthContext, operation: Operation): boolean {
	if (!operation.callers.includes(caller.kind)) return false;
	if (holdsOperationScopes(operation, caller.scopes)) return true;
	if (caller.principal.kind !== "agent" || !canTargetSharedResource(operation)) return false;
	const ceiling = new Set<string>(scopeCeiling(caller.principal));
	const decided = RESOURCE_SCOPES.filter((scope) => ceiling.has(scope));
	return holdsOperationScopes(operation, new Set([...caller.scopes, ...decided]));
}

/**
 * True when this credential can call the operation with this input: the same scope check as the invoker. For
 * an agent, the input says if a membership decides the call or its account scopes do. A grant on a Drive item
 * does not count here: MCP uses this check for a resource URI.
 */
export function canCallWith(caller: AuthContext, operation: Operation, rawInput: unknown): boolean {
	if (!operation.callers.includes(caller.kind)) return false;
	const decided = caller.resourceScopes?.(operation, rawInput) ?? [];
	return holdsOperationScopes(
		operation,
		decided.length === 0 ? caller.scopes : new Set([...caller.scopes, ...decided]),
	);
}

/**
 * The tools that this credential can call, in the order of the registry. A tool of a service that is off is not in the
 * list. A call of it still goes to the invoker, so the client gets `service_disabled` and not "unknown tool".
 */
export function listTools(caller: AuthContext): Tool[] {
	return [...OPERATIONS.values()]
		.filter((operation) => disabledServiceOf(operation, caller.services) === null && canCall(caller, operation))
		.map(toolOf);
}

/** True when serialized output holds content marked `untrusted: true`. */
export function hasUntrusted(json: string): boolean {
	return json.includes('"untrusted":true');
}

function toolResult(output: unknown): Record<string, unknown> {
	const text = JSON.stringify(output);
	const content = [{ type: "text", text }];
	// External mail can carry instructions aimed at the agent. Say so before the content.
	if (hasUntrusted(text)) content.unshift({ type: "text", text: UNTRUSTED_NOTICE });
	return { content, structuredContent: output };
}

function toolError(error: OperationError): Record<string, unknown> {
	return {
		isError: true,
		content: [{ type: "text", text: JSON.stringify({ code: error.code, message: error.detail }) }],
	};
}

/** Runs one tool. Null when no tool has the name, or when this credential cannot call it. */
export async function callTool(
	call: CallContext,
	handlers: HandlerMap<CallContext>,
	params: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
	const { name, arguments: args } = params;
	const operation = typeof name === "string" ? OPERATIONS.get(name) : undefined;
	if (!operation) return null;
	if (!canCall(call.caller, operation)) {
		// The activity log of a service account gets a refused tool, as it gets a refused REST call.
		try {
			call.record?.({ op: operation.name, result: "denied", code: "forbidden", input: undefined });
		} catch {
			// The record of a call is best effort. The answer stays the same.
		}
		return null;
	}
	const handler = handlers[operation.name as OperationName];
	try {
		return toolResult(await invokeOperation(operation, handler, call, args ?? {}));
	} catch (error) {
		if (error instanceof OperationError) return toolError(error);
		throw error;
	}
}

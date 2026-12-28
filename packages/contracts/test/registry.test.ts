import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
	AGENT_SCOPES,
	ALL_SCOPES,
	ALWAYS_ON_OPERATIONS,
	DOMAIN_SERVICES,
	expandTemplate,
	matchTemplate,
	operationList,
	operationServices,
	operations,
	pathParams,
	resourceList,
	resources,
	SERVICE_SCOPE_DESCRIPTIONS,
	SERVICE_SCOPES,
	scopeDescription,
	templateVars,
	toolName,
} from "../src/index.ts";

function shape(schema: z.ZodType): Record<string, z.ZodType> {
	expect(schema).toBeInstanceOf(z.ZodObject);
	return (schema as z.ZodObject).shape;
}

function unwrap(schema: z.ZodType): z.ZodType {
	let current = schema;
	while (current instanceof z.ZodOptional || current instanceof z.ZodDefault) {
		current = current.unwrap() as z.ZodType;
	}
	return current;
}

describe("the operation registry", () => {
	it("keys each operation by its own name, in <domain>.<verb> form", () => {
		for (const [key, operation] of Object.entries(operations)) {
			expect(operation.name).toBe(key);
			expect(operation.name).toMatch(/^[a-z]+\.[a-z_]+$/);
		}
	});

	// A domain without an entry reads as always on, so a new product would ignore the switches of an admin.
	it("gives each domain a service or says that it is always on, and keeps only real operations on", () => {
		const domains = new Set(operationList.map((operation) => operation.name.split(".")[0]));
		expect([...domains].sort()).toEqual(Object.keys(DOMAIN_SERVICES).sort());
		const names = operationList.map((operation) => operation.name);
		expect([...ALWAYS_ON_OPERATIONS].filter((name) => !names.includes(name))).toEqual([]);
		expect(operationServices(operations["docs.get"])).toEqual(["drive"]);
		expect(operationServices(operations["chat.start_call"])).toEqual(["chat", "meet"]);
		expect(operationServices(operations["meet.update_settings"])).toEqual([]);
	});

	// MCP clients refuse tool names outside this pattern, and two tools with one name would hide one.
	it("gives each operation a unique, valid MCP tool name", () => {
		const names = operationList.map(toolName);
		expect(new Set(names).size).toBe(names.length);
		for (const name of names) expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
	});

	it("gives each operation a unique REST route under /api/v1", () => {
		const routes = operationList.map((op) => `${op.http.method} ${op.http.path.replace(/\{[a-z_]+\}/g, "{}")}`);
		expect(new Set(routes).size).toBe(routes.length);
		for (const op of operationList) expect(op.http.path).toMatch(/^\/api\/v1\//);
	});

	// The REST adapter reads path parameters into input fields, and GET input from the query string.
	it("declares each path parameter as an input field, and only scalar GET inputs", () => {
		for (const op of operationList) {
			const fields = shape(op.input);
			for (const param of pathParams(op.http.path)) expect(fields, `${op.name} {${param}}`).toHaveProperty(param);
			if (op.http.method !== "GET") continue;
			for (const [field, schema] of Object.entries(fields)) {
				const inner = unwrap(schema);
				const scalar = inner instanceof z.ZodString || inner instanceof z.ZodNumber || inner instanceof z.ZodEnum;
				expect(scalar, `${op.name}.${field} must be a scalar`).toBe(true);
			}
		}
	});

	// MCP tools publish these JSON Schemas. A schema that cannot convert would break tools/list.
	// An output can be one of some objects, such as the two results of `mail.send`. Each of them is an object.
	it("converts each input and output schema to JSON Schema", () => {
		for (const op of operationList) {
			expect(z.toJSONSchema(op.input, { io: "input" })).toMatchObject({ type: "object" });
			const output = z.toJSONSchema(op.output, { io: "output" });
			for (const shape of output.oneOf ?? output.anyOf ?? [output]) {
				expect(shape, op.name).toMatchObject({ type: "object" });
			}
		}
	});

	// An agent key can never hold a scope outside AGENT_SCOPES, so such an operation must not list agents.
	it("lists agents as callers only where an agent token can hold every scope", () => {
		for (const op of operationList) {
			if (!op.callers.includes("agent")) continue;
			for (const scope of [...op.scopes, ...(op.anyOfScopes ?? [])]) {
				expect(AGENT_SCOPES, `${op.name} needs ${scope}`).toContain(scope);
			}
		}
	});

	// A service account is stored as an agent, so a product applies the agent rules to it. Its tokens hold
	// less than an agent key: no keys, no directory changes and no webhooks. A new operation refuses it until
	// its callers name it.
	it("lists service accounts as callers only where an agent can call and a service account can hold every scope", () => {
		expect(AGENT_SCOPES).toEqual(expect.arrayContaining([...SERVICE_SCOPES]));
		for (const scope of [
			"account.keys",
			"directory.write",
			"mail.webhooks",
			"chat.webhooks",
			"drive.webhooks",
			"calendar.webhooks",
			"webhooks.read",
		]) {
			expect(SERVICE_SCOPES).not.toContain(scope);
		}
		const serviceOps = operationList.filter((op) => op.callers.includes("service"));
		for (const op of serviceOps) {
			expect(op.callers, op.name).toContain("agent");
			for (const scope of [...op.scopes, ...(op.anyOfScopes ?? [])]) {
				expect(SERVICE_SCOPES, `${op.name} needs ${scope}`).toContain(scope);
			}
		}
		const refused =
			/^(oauth|webhooks)\.|^chat\.(subscribe_push|unsubscribe_push|get_notification_settings|set_notification_settings|set_room_notification_level|set_status)$|_webhook/;
		expect(serviceOps.map((op) => op.name).filter((name) => refused.test(name))).toEqual([]);
		// Each agent operation that a service account can hold the scopes of is open to it, so the two kinds do not drift.
		const missed = operationList.filter(
			(op) =>
				op.callers.includes("agent") &&
				!op.callers.includes("service") &&
				!refused.test(op.name) &&
				[...op.scopes, ...(op.anyOfScopes ?? [])].every((scope) => SERVICE_SCOPES.includes(scope)),
		);
		expect(missed.map((op) => op.name)).toEqual([]);
	});

	// The Access summary of a service account and `missing_scopes` show these texts. A text for a person ("your
	// mail", rights of owners and admins) would tell a wrong story about the account.
	it("names the service account, and no right of a person, in the scope text of a service account", () => {
		for (const scope of SERVICE_SCOPES) {
			const text = scopeDescription(scope, "service");
			expect(text, scope).toBe(SERVICE_SCOPE_DESCRIPTIONS[scope as keyof typeof SERVICE_SCOPE_DESCRIPTIONS]);
			expect(text, scope).not.toMatch(/\byour?\b/i);
			expect(text, scope).not.toMatch(/owners and admins/i);
		}
		expect(scopeDescription("mail.read", "human")).toMatch(/your mail/);
	});

	it("takes a lifetime for a new API token in days or as a time, never both, within the limit", () => {
		const input = operations["account.create_api_key"].input;
		const base = { label: "ci", scopes: [ALL_SCOPES[0]] };
		expect(input.safeParse({ ...base, expires_in_days: 7 }).success).toBe(true);
		expect(input.safeParse({ ...base, expires_at: "2030-01-01T00:00:00Z" }).success).toBe(true);
		expect(input.safeParse(base).success).toBe(true);
		expect(input.safeParse({ ...base, expires_in_days: 7, expires_at: "2030-01-01T00:00:00Z" }).success).toBe(false);
		expect(input.safeParse({ ...base, expires_in_days: 0 }).success).toBe(false);
		expect(input.safeParse({ ...base, expires_in_days: 731 }).success).toBe(false);
		expect(input.safeParse({ ...base, expires_at: "tomorrow" }).success).toBe(false);
	});

	it("marks an operation read-only only when it is a GET, and a GET only when it is read-only", () => {
		for (const op of operationList) expect(op.annotations.readOnly, op.name).toBe(op.http.method === "GET");
	});
});

describe("the resource registry", () => {
	// A resource read must change nothing, and the adapter fills the read input from the URI variables.
	it("reads each resource with a read-only operation that takes each URI variable", () => {
		for (const [key, resource] of Object.entries(resources)) {
			expect(resource.name).toBe(key);
			const read = operations[resource.read.operation];
			const list = operations[resource.list.operation];
			expect(read.annotations.readOnly, resource.name).toBe(true);
			expect(list.annotations.readOnly, resource.name).toBe(true);
			const fields = shape(read.input);
			for (const name of templateVars(resource.uriTemplate))
				expect(fields, `${resource.name} {${name}}`).toHaveProperty(name);
		}
		const templates = resourceList.map((resource) => resource.uriTemplate);
		expect(new Set(templates).size).toBe(templates.length);
	});

	// The adapter finds the resource of a URI with this match. A loose match would accept a URI that names something else.
	it("matches a URI only when each variable is one whole path segment", () => {
		const template = "asterra://mail/{mailbox_id}/inbox";
		const id = "tmb_01JC0000000000000000000000";
		expect(matchTemplate(template, expandTemplate(template, { mailbox_id: id }))).toEqual({ mailbox_id: id });
		expect(expandTemplate(template, { mailbox_id: "a/b" })).toBe("asterra://mail/a%2Fb/inbox");
		expect(matchTemplate(template, "asterra://mail/a%2Fb/inbox")).toEqual({ mailbox_id: "a/b" });
		for (const uri of [
			"asterra://mail//inbox",
			"asterra://mail/a/b/inbox",
			`asterra://mail/${id}/inbox?x=1`,
			`asterra://mail/${id}/inbox/`,
			`xasterra://mail/${id}/inbox`,
			"asterra://mail/%E0%A4%A/inbox",
		]) {
			expect(matchTemplate(template, uri), uri).toBeNull();
		}
	});
});

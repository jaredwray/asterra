import { operationList } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import { registryStats } from "../../scripts/lib/registry.ts";

// The Next build inlines these values (next.config.ts). Here the test sets them, as the content build would.
const stats = registryStats();
process.env.ASTERRA_OPERATION_COUNT = String(stats.operations);
process.env.ASTERRA_AGENT_OPERATION_COUNT = String(stats.agentOperations);
const { DAY_ONE, MEMBERS } = await import("../../src/content/home.ts");

// The home page names MCP tools as proof. Each name must be a real operation that an agent can call, or the page
// tells a lie when an operation is renamed or closed to agents.
const agentTools = new Set(
	operationList
		.filter((operation) => operation.callers.includes("agent"))
		.map((operation) => operation.name.replace(".", "_")),
);

const named = [
	...DAY_ONE.steps.flatMap((step) => step.parts.flatMap((part) => (typeof part === "string" ? [] : [part.tool]))),
	...MEMBERS.connect.tools,
];

describe("the MCP tools on the home page", () => {
	it.each(named)("%s is an operation that an agent can call", (tool) => {
		expect(agentTools.has(tool)).toBe(true);
	});
});

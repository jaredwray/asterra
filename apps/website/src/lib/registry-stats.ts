// Numbers from the operation registry (packages/contracts). scripts/build-content.ts counts them, and
// next.config.ts inlines them at build time. So the page shows the registry of the same commit, and the Worker
// bundle does not contain the registry.

function count(value: string | undefined, name: string): number {
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed <= 0) {
		throw new Error(`${name} is not set. Run \`pnpm --filter @asterra/website content\` before the Next build.`);
	}
	return parsed;
}

/** All operations. REST serves each one, and the web app uses them. */
export const OPERATION_COUNT = count(process.env.ASTERRA_OPERATION_COUNT, "ASTERRA_OPERATION_COUNT");

/** The operations that accept an agent as the caller. MCP lists each one as a tool for an agent. */
export const AGENT_OPERATION_COUNT = count(process.env.ASTERRA_AGENT_OPERATION_COUNT, "ASTERRA_AGENT_OPERATION_COUNT");

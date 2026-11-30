import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { operationList } from "@asterra/contracts";
import { GENERATED_DIR } from "./paths.ts";

export type RegistryStats = { operations: number; agentOperations: number };

/** Counts the operations of the registry (packages/contracts). */
export function registryStats(): RegistryStats {
	return {
		operations: operationList.length,
		agentOperations: operationList.filter((operation) => operation.callers.includes("agent")).length,
	};
}

/**
 * Writes .generated/registry-stats.json. next.config.ts reads it and gives the numbers to the pages as build-time
 * constants, so the Worker bundle does not contain the registry.
 */
export async function writeRegistryStats(dir = GENERATED_DIR): Promise<string> {
	await mkdir(dir, { recursive: true });
	const file = path.join(dir, "registry-stats.json");
	await writeFile(file, `${JSON.stringify(registryStats())}\n`);
	return file;
}

import { newsletterDeps } from "../../../../src/newsletter/env.ts";
import { handleConfig } from "../../../../src/newsletter/handlers.ts";

export const dynamic = "force-dynamic";

export function GET(): Response {
	return handleConfig(newsletterDeps());
}

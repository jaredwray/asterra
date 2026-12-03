import { runFeedback } from "../../../../src/feedback/env.ts";
import { handleConfig } from "../../../../src/feedback/handlers.ts";

export const dynamic = "force-dynamic";

export function GET(): Promise<Response> {
	return runFeedback((deps) => handleConfig(deps));
}

import { runFeedback } from "../../../../src/feedback/env.ts";
import { handleVoter } from "../../../../src/feedback/handlers.ts";

export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
	return runFeedback((deps) => handleVoter(request, deps));
}

import { runFeedback } from "../../../../../src/feedback/env.ts";
import { handleAdminList } from "../../../../../src/feedback/handlers.ts";

export const dynamic = "force-dynamic";

export function GET(request: Request): Promise<Response> {
	return runFeedback((deps) => handleAdminList(request, deps));
}

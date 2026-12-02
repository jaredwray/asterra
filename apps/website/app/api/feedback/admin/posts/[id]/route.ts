import { runFeedback } from "../../../../../../src/feedback/env.ts";
import { handleAdminAction } from "../../../../../../src/feedback/handlers.ts";

export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
	const { id } = await context.params;
	return runFeedback((deps) => handleAdminAction(request, deps, id));
}

import { runNewsletter } from "../../../../src/newsletter/env.ts";
import { handleUnsubscribe } from "../../../../src/newsletter/handlers.ts";

export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
	return runNewsletter((deps) => handleUnsubscribe(request, deps));
}

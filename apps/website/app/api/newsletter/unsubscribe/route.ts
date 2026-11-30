import { newsletterDeps } from "../../../../src/newsletter/env.ts";
import { guarded, handleUnsubscribe } from "../../../../src/newsletter/handlers.ts";

export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
	return guarded(() => handleUnsubscribe(request, newsletterDeps()));
}

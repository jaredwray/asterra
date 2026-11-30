import { newsletterDeps } from "../../../../src/newsletter/env.ts";
import { guarded, handleSubscribe } from "../../../../src/newsletter/handlers.ts";

export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
	return guarded(() => handleSubscribe(request, newsletterDeps()));
}

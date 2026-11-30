import { runNewsletter } from "../../../../src/newsletter/env.ts";
import { handleSubscribe } from "../../../../src/newsletter/handlers.ts";

export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
	return runNewsletter((deps) => handleSubscribe(request, deps));
}

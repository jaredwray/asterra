import { runNewsletter } from "../../../../src/newsletter/env.ts";
import { handleConfirm } from "../../../../src/newsletter/handlers.ts";

export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
	return runNewsletter((deps) => handleConfirm(request, deps));
}

import { newsletterDeps } from "../../../../src/newsletter/env.ts";
import { guarded, handleConfirm } from "../../../../src/newsletter/handlers.ts";

export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
	return guarded(() => handleConfirm(request, newsletterDeps()));
}

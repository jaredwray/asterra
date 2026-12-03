import { runFeedback } from "../../../../src/feedback/env.ts";
import { handleCreatePost, handleListPosts } from "../../../../src/feedback/handlers.ts";

export const dynamic = "force-dynamic";

export function GET(request: Request): Promise<Response> {
	return runFeedback((deps) => handleListPosts(request, deps));
}

export function POST(request: Request): Promise<Response> {
	return runFeedback((deps) => handleCreatePost(request, deps));
}

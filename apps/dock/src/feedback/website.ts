import { FEEDBACK_SITE_URL, FeedbackPostCreated, type FeedbackPostInput } from "@asterra/contracts";
import { log, OperationError } from "../platform/index.ts";

// The one outbound call of feedback: send a post to the public website. The origin is a constant
// (`FEEDBACK_SITE_URL`), so a setting cannot change the host. No log line holds the text of the report.

const POSTS_URL = `${FEEDBACK_SITE_URL}/api/feedback/posts`;
const CONFIRM_PREFIX = `${FEEDBACK_SITE_URL}/feedback/confirm?`;
const TIMEOUT_MS = 10_000;

export interface CreatedPost {
	postId: string;
	confirmUrl: string;
	/** Unix time in milliseconds. */
	expiresAt: number;
}

/** The text of an error for each status of the website. The text never holds the answer of the website. */
function failure(status: number): OperationError {
	if (status === 400) return new OperationError("unavailable", "The website did not accept the report.");
	if (status === 429) {
		return new OperationError("unavailable", "The website gets too many reports now. Try again later.");
	}
	if (status === 503)
		return new OperationError("unavailable", "The website cannot take feedback now. Try again later.");
	return new OperationError("unavailable", "The website did not answer correctly. Try again later.");
}

/** Sends the post and returns its id and the confirmation link. Throws `unavailable` when the website fails. */
export async function createPost(post: FeedbackPostInput): Promise<CreatedPost> {
	let response: Response;
	try {
		response = await fetch(POSTS_URL, {
			method: "POST",
			headers: { accept: "application/json", "content-type": "application/json", "user-agent": "asterra-feedback" },
			body: JSON.stringify(post),
			signal: AbortSignal.timeout(TIMEOUT_MS),
			redirect: "manual",
		});
	} catch (error) {
		const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
		log("warn", "feedback: the website request failed", { reason: timeout ? "timeout" : "network" });
		throw new OperationError(
			"unavailable",
			timeout
				? "The website did not answer in time. Try again later."
				: "Asterra could not reach the website. Try again later.",
		);
	}
	// 201 is a new post. 200 is the post of a request before, with a new link.
	if (response.status !== 201 && response.status !== 200) {
		await response.body?.cancel();
		log("warn", "feedback: the website refused the post", { status: response.status });
		throw failure(response.status);
	}
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		throw failure(502);
	}
	const parsed = FeedbackPostCreated.safeParse(body);
	// The link must go to the human check on the website, never to a different host or page.
	if (!parsed.success || !parsed.data.confirm_url.startsWith(CONFIRM_PREFIX)) throw failure(502);
	return {
		postId: parsed.data.post_id,
		confirmUrl: parsed.data.confirm_url,
		expiresAt: Date.parse(parsed.data.expires_at),
	};
}

import { z } from "./zod.ts";

// The wire format between an Asterra instance and the public website. `feedback.submit` sends one post to
// `POST {FEEDBACK_SITE_URL}/api/feedback/posts`. The website validates it with the same schema. This module
// imports only zod, so the website can import it alone through `@asterra/contracts/feedback-post`.

/**
 * The origin of the public website that gets the feedback of each instance. The host is a constant, so a setting
 * cannot send reports to a different host. Change it to the production origin when that instance exists.
 */
export const FEEDBACK_SITE_URL = "https://dev.asterra.org";

export const FEEDBACK_POST_LIMITS = {
	titleChars: 120,
	descriptionChars: 5000,
	authorNameChars: 100,
	attachments: 5,
	attachmentUrlChars: 400,
} as const;

/** One line of text with no control characters. */
const line = (max: number) =>
	z
		.string()
		.trim()
		.max(max)
		.refine((text) => !/\p{Cc}/u.test(text), "Use one line of text.");

/** One line of text that is not empty. */
const oneLine = (max: number) => line(max).refine((text) => text.length > 0, "Enter some text.");

export const FeedbackPostKind = z.enum(["bug", "idea"]);
export type FeedbackPostKind = z.infer<typeof FeedbackPostKind>;

/** The host of an instance, with an optional port. Never a path, a user or a scheme. */
export const FeedbackInstanceHost = z
	.string()
	.trim()
	.toLowerCase()
	.max(260)
	.regex(/^[a-z0-9](?:[a-z0-9.-]{0,252}[a-z0-9])?(?::[0-9]{1,5})?$/, "must be a host name");

/** The public address of a feedback attachment on an instance: the scheme, the host, then the path. */
const ATTACHMENT_URL =
	/^(https?):\/\/([a-z0-9.-]+(?::[0-9]{1,5})?|\[::1\](?::[0-9]{1,5})?)\/dl\/feedback\/fba_[0-9A-HJKMNP-TV-Z]{26}\/[A-Za-z0-9_-]{43}$/;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * True when `url` is the public address of an attachment on `host`: https (http only on a local host), the same
 * host, the path `/dl/feedback/<id>/<token>`, and no user, query or fragment.
 */
export function isAttachmentUrlOf(url: string, host: string): boolean {
	const match = ATTACHMENT_URL.exec(url);
	if (!match || match[2] !== host) return false;
	return match[1] === "https" || LOCAL_HOSTS.has(host.replace(/:[0-9]+$/, ""));
}

export const FeedbackPostContext = z.strictObject({
	app_version: line(40).optional(),
	/** The kind of the page, such as `mail` or `admin/general`. Never an id or a query string. */
	page: z
		.string()
		.regex(/^[a-z0-9/-]{1,60}$/, "Use the kind of the page, such as mail.")
		.optional(),
	user_agent: line(300).optional(),
});
export type FeedbackPostContext = z.infer<typeof FeedbackPostContext>;

/**
 * One report from an instance. After a person passes the human check on the website and a maintainer approves
 * the post, the kind, the title, the description, the author name, the attachments, the version and the page are
 * public. The host, the report id and the browser stay with the maintainers.
 */
export const FeedbackPostInput = z
	.strictObject({
		kind: FeedbackPostKind,
		title: oneLine(FEEDBACK_POST_LIMITS.titleChars),
		description: z.string().trim().min(1).max(FEEDBACK_POST_LIMITS.descriptionChars),
		/** The display name of the person, or null when they do not share it. */
		author_name: oneLine(FEEDBACK_POST_LIMITS.authorNameChars).nullable(),
		instance: z.strictObject({
			host: FeedbackInstanceHost,
			report_id: z.string().regex(/^fbr_[0-9A-HJKMNP-TV-Z]{26}$/, "must be the id of a report"),
		}),
		context: FeedbackPostContext,
		attachments: z
			.array(
				z.strictObject({
					kind: z.enum(["image", "video"]),
					url: z.string().max(FEEDBACK_POST_LIMITS.attachmentUrlChars),
				}),
			)
			.max(FEEDBACK_POST_LIMITS.attachments),
	})
	.refine(
		(post) => post.attachments.every((item) => isAttachmentUrlOf(item.url, post.instance.host)),
		"Each attachment must be an address /dl/feedback/… on the host of the instance.",
	);
export type FeedbackPostInput = z.infer<typeof FeedbackPostInput>;

/** The answer of the website to a new post: the link where the person passes the human check. */
export const FeedbackPostCreated = z.object({
	post_id: z.string().regex(/^[0-9a-f]{32}$/),
	confirm_url: z.string(),
	expires_at: z.iso.datetime(),
});
export type FeedbackPostCreated = z.infer<typeof FeedbackPostCreated>;

/** The facts that make one post. The server supplies the host and the report id. */
export interface FeedbackPostFacts {
	kind: FeedbackPostKind;
	title: string;
	description: string;
	author_name: string | null;
	host: string;
	report_id: string;
	context: FeedbackPostContext;
	attachments: readonly { kind: "image" | "video"; url: string }[];
}

/**
 * The post that an instance sends to the website. The Worker sends this value, and the web app shows the same
 * value before the person sends it.
 */
export function buildFeedbackPost(facts: FeedbackPostFacts): FeedbackPostInput {
	return {
		kind: facts.kind,
		title: facts.title.replace(/\s+/g, " ").trim(),
		description: facts.description.trim(),
		author_name: facts.author_name?.replace(/\s+/g, " ").trim().slice(0, FEEDBACK_POST_LIMITS.authorNameChars) || null,
		instance: { host: facts.host, report_id: facts.report_id },
		context: facts.context,
		attachments: facts.attachments.map((item) => ({ kind: item.kind, url: item.url })),
	};
}

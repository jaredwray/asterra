import { prefixedId, Timestamp } from "./common.ts";
import { DRIVE_LIMITS } from "./drive.ts";
import { FEEDBACK_POST_LIMITS, FEEDBACK_SITE_URL, FeedbackPostContext, FeedbackPostKind } from "./feedback-post.ts";
import { defineOperation } from "./operation.ts";
import { z } from "./zod.ts";

// Feedback: a person reports a bug or asks for a feature from the web app. Each report goes to the public
// website as a post (see feedback-post.ts). The person passes a human check on the website, and a maintainer
// approves the post before it is public. Then visitors vote it up or down. The feature is off by default.
// Screenshots and screen recordings stay in R2 on the instance, and the post links to them.

export const FEEDBACK_LIMITS = {
	titleChars: FEEDBACK_POST_LIMITS.titleChars,
	descriptionChars: FEEDBACK_POST_LIMITS.descriptionChars,
	/** The attachments of one report. */
	attachments: FEEDBACK_POST_LIMITS.attachments,
	/** The attachments of one person that no report holds yet. */
	pendingAttachments: 10,
	attachmentBytes: DRIVE_LIMITS.fileBytes,
	/** The reports of one person in one hour and in one day, and of the organization in one day. */
	reportsPerHour: 5,
	reportsPerDay: 20,
	orgReportsPerDay: 200,
	/** The requests to the website for one report: the first try and the tries again with the same idempotency key. */
	attemptsPerReport: 3,
	/** The hours that an attachment that no report holds stays. */
	pendingHours: 24,
	/** The days that an attachment of a sent report stays. */
	attachmentDays: 180,
	/** The longest screen recording that the web app makes. */
	recordingSeconds: 60,
} as const;

/** The types of an attachment. The server finds the type from the bytes, never from the name. */
export const FEEDBACK_ATTACHMENT_TYPES = ["image/png", "image/jpeg", "image/webp", "video/webm", "video/mp4"] as const;

export const FeedbackKind = FeedbackPostKind;
export type FeedbackKind = z.infer<typeof FeedbackKind>;

export const FeedbackReportId = prefixedId("fbr");
export const FeedbackAttachmentId = prefixedId("fba");

/** The secret part of the address of an attachment: 32 random bytes in base64url. */
export const FeedbackAttachmentToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/, "must be the token of the attachment");

export const FeedbackSettings = z.object({
	/** True when an owner or an admin turned on feedback. The default is off. */
	enabled: z.boolean(),
});
export type FeedbackSettings = z.infer<typeof FeedbackSettings>;

export const FeedbackStatus = z.object({
	/** True when an owner or an admin turned on feedback. */
	enabled: z.boolean(),
	/** True when this caller can send a report: feedback is on and the caller is a person with feedback.write. */
	can_submit: z.boolean(),
	/** The public page of the posts on the website, or null when feedback is off. */
	site_url: z.url().nullable(),
	limits: z.object({
		title_chars: z.number().int(),
		description_chars: z.number().int(),
		attachments: z.number().int(),
		attachment_bytes: z.number().int(),
		recording_seconds: z.number().int(),
	}),
});
export type FeedbackStatus = z.infer<typeof FeedbackStatus>;

export const FeedbackAttachment = z.object({
	id: FeedbackAttachmentId,
	kind: z.enum(["image", "video"]),
	mime_type: z.enum(FEEDBACK_ATTACHMENT_TYPES),
	size: z.number().int(),
	/** The size in pixels of an image. Null for a video. */
	width: z.number().int().nullable(),
	height: z.number().int().nullable(),
	/** The secret part of `url`. Send it back in feedback.submit. */
	token: FeedbackAttachmentToken,
	/** The public address of the attachment. Each person with the address can open it, with no sign-in. */
	url: z.url(),
	created_at: Timestamp,
});
export type FeedbackAttachment = z.infer<typeof FeedbackAttachment>;

const oneLine = (max: number) =>
	z
		.string()
		.trim()
		.max(max)
		.refine((text) => !/\p{Cc}/u.test(text), "Use one line of text.");

/** The page of the web app: a kind such as `mail` or `admin/general`, never an id or a query string. */
export const FeedbackPage = z.string().regex(/^[a-z0-9/-]{1,60}$/, "Use the kind of the page, such as mail.");

export const FeedbackContext = FeedbackPostContext;
export type FeedbackContext = FeedbackPostContext;

const ADMIN_ONLY = "Owners and admins only.";
const PUBLIC = `The report goes to the public website (${FEEDBACK_SITE_URL}/feedback/). After the person passes a human check there and a maintainer approves it, each person on the internet can read it, open its attachments and vote on it.`;

const getStatus = defineOperation({
	name: "feedback.get_status",
	summary: "Get the state of feedback",
	description:
		"Returns whether people can send feedback, the public page of the posts on the website, and the limits of a report. Feedback is off by default.",
	http: { method: "GET", path: "/api/v1/feedback" },
	scopes: ["account.read"],
	callers: ["human", "agent", "service"],
	annotations: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
	input: z.strictObject({}),
	output: FeedbackStatus,
	errors: [],
});

const getSettings = defineOperation({
	name: "feedback.get_settings",
	summary: "Get the feedback settings of the organization",
	description: `${ADMIN_ONLY} Returns whether feedback is on.`,
	http: { method: "GET", path: "/api/v1/feedback/settings" },
	scopes: ["directory.read"],
	callers: ["human"],
	annotations: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
	auditDenied: true,
	input: z.strictObject({}),
	output: FeedbackSettings,
	errors: [],
});

const updateSettings = defineOperation({
	name: "feedback.update_settings",
	summary: "Change the feedback settings of the organization",
	description: `${ADMIN_ONLY} Turns feedback on or off. ${PUBLIC}`,
	http: { method: "POST", path: "/api/v1/feedback/settings" },
	scopes: ["directory.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: true, openWorld: false },
	auditDenied: true,
	input: z.strictObject({ enabled: z.boolean() }),
	output: FeedbackSettings,
	errors: ["invalid"],
});

const uploadAttachment = defineOperation({
	name: "feedback.upload_attachment",
	summary: "Add a screenshot or a screen recording to a feedback report",
	description: `Stores a PNG, JPEG or WebP image, or a WebM or MP4 video, for a report that you send later with feedback.submit. The content is base64, at most 10 MiB. The server reads the type from the bytes. The answer has the public address of the file. An attachment that no report holds goes away after ${FEEDBACK_LIMITS.pendingHours} hours. ${PUBLIC}`,
	http: { method: "POST", path: "/api/v1/feedback/attachments" },
	scopes: ["feedback.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: false, openWorld: false },
	input: z.strictObject({
		name: oneLine(255).optional(),
		content_base64: z
			.string()
			.max(Math.ceil(FEEDBACK_LIMITS.attachmentBytes / 3) * 4, "must be at most 10 MiB")
			.regex(/^[A-Za-z0-9+/]*={0,2}$/, "must be base64"),
	}),
	output: FeedbackAttachment,
	errors: ["forbidden", "invalid", "payload_too_large", "rate_limited", "unavailable"],
});

const deleteAttachment = defineOperation({
	name: "feedback.delete_attachment",
	summary: "Remove an attachment of feedback",
	description:
		"Removes a screenshot or a screen recording at once, also after its report went to the website. Its address then stops. You can remove your own attachments. Owners and admins can remove each attachment.",
	http: { method: "DELETE", path: "/api/v1/feedback/attachments/{attachment_id}" },
	scopes: ["feedback.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
	input: z.strictObject({ attachment_id: FeedbackAttachmentId }),
	output: z.object({ deleted: z.boolean() }),
	errors: [],
});

const submit = defineOperation({
	name: "feedback.submit",
	summary: "Send a bug report or an idea to the public website",
	description: `Sends the report to the website and returns confirm_url. ${PUBLIC} Open confirm_url in a browser before confirm_expires_at, pass the human check, and send the post for review. The post has your display name only when include.name is true. The maintainers also see the host of this instance, the report id and the browser. Add attachments from feedback.upload_attachment with their id and token. Only a person can send feedback.`,
	http: { method: "POST", path: "/api/v1/feedback/reports" },
	scopes: ["feedback.write"],
	callers: ["human"],
	annotations: { readOnly: false, destructive: false, idempotent: false, openWorld: true },
	input: z.strictObject({
		kind: FeedbackKind,
		title: z.string().trim().min(1).max(FEEDBACK_LIMITS.titleChars),
		description: z.string().trim().min(1).max(FEEDBACK_LIMITS.descriptionChars),
		attachments: z
			.array(z.strictObject({ id: FeedbackAttachmentId, token: FeedbackAttachmentToken }))
			.max(FEEDBACK_LIMITS.attachments)
			.refine((list) => new Set(list.map((item) => item.id)).size === list.length, "Name each attachment one time.")
			.default([]),
		include: z.strictObject({ name: z.boolean() }),
		context: FeedbackContext.default({}),
		idempotency_key: z.string().min(1).max(255).optional(),
	}),
	output: z.object({
		report_id: FeedbackReportId,
		delivery: z.literal("website"),
		/** The id of the post on the website. */
		post_id: z.string(),
		/** The page on the website where the person passes the human check and sends the post for review. */
		confirm_url: z.url(),
		confirm_expires_at: Timestamp,
	}),
	errors: ["forbidden", "invalid", "not_found", "rate_limited", "conflict", "unavailable"],
});

export const feedbackOperations = {
	"feedback.get_status": getStatus,
	"feedback.get_settings": getSettings,
	"feedback.update_settings": updateSettings,
	"feedback.upload_attachment": uploadAttachment,
	"feedback.delete_attachment": deleteAttachment,
	"feedback.submit": submit,
} as const;

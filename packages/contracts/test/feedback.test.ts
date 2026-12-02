import { describe, expect, it } from "vitest";
import { buildFeedbackPost, type FeedbackPostFacts, FeedbackPostInput, operations } from "../src/index.ts";

// A feedback post goes from an instance to the public website. The schema is the contract of both sides: the
// website shows the attachment links of an approved post, so a link must never point to a different host.

const TOKEN = "t".repeat(43);
const ATTACHMENT = `https://dock.example.com/dl/feedback/fba_01JD3V0Y9XG8Q2W4E6R8T0Y2V4/${TOKEN}`;

const base: FeedbackPostFacts = {
	kind: "idea",
	title: "  Dark mode\nfor Sheets ",
	description: "Please add it.",
	author_name: "Ada Lovelace",
	host: "dock.example.com",
	report_id: "fbr_01JD3V0Y9XG8Q2W4E6R8T0Y2V4",
	context: { app_version: "0.0.0", page: "sheets" },
	attachments: [{ kind: "image", url: ATTACHMENT }],
};

describe("buildFeedbackPost", () => {
	it("makes a post that the website accepts, with the title on one line", () => {
		const post = buildFeedbackPost(base);
		expect(post.title).toBe("Dark mode for Sheets");
		expect(FeedbackPostInput.safeParse(post).success).toBe(true);
		expect(buildFeedbackPost({ ...base, author_name: null }).author_name).toBeNull();
	});
});

describe("FeedbackPostInput", () => {
	const post = buildFeedbackPost(base);
	const withUrl = (url: string) => ({ ...post, attachments: [{ kind: "image", url }] });

	it.each([
		["a different host", ATTACHMENT.replace("dock.example.com", "evil.example")],
		["http on a public host", ATTACHMENT.replace("https:", "http:")],
		["a query string", `${ATTACHMENT}?x=1`],
		["a user name", ATTACHMENT.replace("https://", "https://ada@")],
		["a different path", "https://dock.example.com/dl/drive/fba_01JD3V0Y9XG8Q2W4E6R8T0Y2V4/t"],
		["a script address", "javascript:alert(1)"],
	])("refuses an attachment with %s", (_name, url) => {
		expect(FeedbackPostInput.safeParse(withUrl(url)).success).toBe(false);
	});

	it("accepts http only for a local instance", () => {
		const local = buildFeedbackPost({
			...base,
			host: "localhost:8787",
			attachments: [{ kind: "video", url: ATTACHMENT.replace("https://dock.example.com", "http://localhost:8787") }],
		});
		expect(FeedbackPostInput.safeParse(local).success).toBe(true);
	});

	it("refuses a title with a control character and a host with a path", () => {
		expect(FeedbackPostInput.safeParse({ ...post, title: "a\u0007b" }).success).toBe(false);
		expect(FeedbackPostInput.safeParse({ ...post, instance: { ...post.instance, host: "a.example/x" } }).success).toBe(
			false,
		);
	});
});

describe("feedback.submit input", () => {
	const input = operations["feedback.submit"].input;
	const valid = { kind: "bug", title: "x", description: "y", include: { name: true } };

	it("refuses a page with an id or a query string", () => {
		expect(input.safeParse({ ...valid, context: { page: "mail" } }).success).toBe(true);
		expect(input.safeParse({ ...valid, context: { page: "mail?thread=thr_1" } }).success).toBe(false);
		expect(input.safeParse({ ...valid, context: { page: "mail/thr_01ABC" } }).success).toBe(false);
	});
});

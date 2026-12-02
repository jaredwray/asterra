// The public view of a feedback post, as the API gives it to the pages of the site.

export type PublicPost = {
	id: string;
	kind: "bug" | "idea";
	title: string;
	description: string;
	author_name: string | null;
	app_version: string | null;
	page: string | null;
	attachments: { kind: "image" | "video"; url: string }[];
	published_at: string | null;
	up: number;
	down: number;
	/** The vote of this visitor: 1, -1 or 0. */
	my_vote?: number;
};

/** The localStorage key of the voter token. The site sets no cookie. */
export const VOTER_STORAGE_KEY = "asterra-feedback-voter";

// Site-wide values. The build reads SITE_URL. The prerendered pages keep the value of the build.

export const SITE_URL = process.env.SITE_URL ?? "http://localhost:8788";
export const GITHUB_URL = "https://github.com/jaredwray/soldock";
export const SITE_NAME = "Asterra";
export const SITE_TITLE = "Asterra: the open-source workspace for people and AI agents";
export const SITE_DESCRIPTION =
	"Asterra is an open-source replacement for Google Workspace and Slack. An AI agent is a member with its own mailbox. It runs in your own Cloudflare account, with no fee for each person.";

/** A link to a file on the main branch of the repository. */
export function githubBlob(path: string): string {
	return `${GITHUB_URL}/blob/main/${path}`;
}

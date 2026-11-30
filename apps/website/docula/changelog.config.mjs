// docula config of the changelog site (/changelog/). scripts/lib/changelog.ts copies this file into
// .docula/changelog-site. The entries are in content/changelog.
const siteUrl = process.env.SITE_URL ?? "http://localhost:8788";

export const options = {
	template: "modern",
	siteTitle: "Asterra changelog",
	siteDescription: "What is new in Asterra.",
	siteUrl,
	homeUrl: "/",
	baseUrl: "/changelog",
	changelogPath: "",
	changelogPerPage: 20,
	autoReadme: false,
	enableLlmsTxt: true,
	enableSearch: true,
	enableReleaseChangelog: false,
};

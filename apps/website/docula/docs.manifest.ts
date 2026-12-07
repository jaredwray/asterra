// The pages of the docs site (/docs/). Each entry reads one Markdown file in place. scripts/lib/docs.ts adds the
// front matter and rewrites the links. A relative link to a file that is not in this list goes to GitHub.
// Paths of `source` are relative to the root of the repository.

export type DocEntry = {
	/** The Markdown file, relative to the root of the repository. */
	source: string;
	/** The URL segment: /docs/<slug>/. The slug "index" is the landing page at /docs/. */
	slug: string;
	title: string;
	navTitle: string;
	description: string;
	order: number;
};

export const DOCS: readonly DocEntry[] = [
	{
		source: "apps/website/content/docs/index.md",
		slug: "index",
		title: "Asterra documentation",
		navTitle: "Overview",
		description: "The guides of Asterra: self-hosting, agents and development.",
		order: 1,
	},
	{
		source: "docs/self-hosting.md",
		slug: "self-hosting",
		title: "Self-hosting",
		navTitle: "Self-hosting",
		description: "Install Asterra in your own Cloudflare account, set up Mail and Meet, upgrade it, and back it up.",
		order: 2,
	},
	{
		source: "docs/agents.md",
		slug: "agents",
		title: "Agents",
		navTitle: "Agents",
		description: "Connect an AI agent to Asterra through MCP, and use its tools.",
		order: 3,
	},
	{
		source: "docs/development.md",
		slug: "development",
		title: "Development",
		navTitle: "Development",
		description: "Run Asterra on your computer, test it, and change it.",
		order: 4,
	},
];

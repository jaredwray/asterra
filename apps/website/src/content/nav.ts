import { GITHUB_URL, githubBlob } from "../lib/site.ts";

export type NavLink = { label: string; href: string; external?: boolean };

export const HEADER_LINKS: readonly NavLink[] = [
	{ label: "Features", href: "/#features" },
	{ label: "Agents", href: "/#agents" },
	{ label: "Cost", href: "/#cost" },
	{ label: "Install", href: "/#install" },
	{ label: "Download", href: "/download" },
	{ label: "Docs", href: "/docs/" },
	{ label: "Changelog", href: "/changelog/" },
	{ label: "Feedback", href: "/feedback" },
];

export const FOOTER_COLUMNS: readonly { title: string; links: readonly NavLink[] }[] = [
	{
		title: "Product",
		links: [
			{ label: "Features", href: "/#features" },
			{ label: "Agents", href: "/#agents" },
			{ label: "Cost", href: "/#cost" },
			{ label: "Install", href: "/#install" },
			{ label: "Download the app", href: "/download" },
			{ label: "Changelog", href: "/changelog/" },
			{ label: "Feedback", href: "/feedback" },
		],
	},
	{
		title: "Documentation",
		links: [
			{ label: "Self-hosting", href: "/docs/self-hosting/" },
			{ label: "The Asterra app", href: "/docs/app/" },
			{ label: "Agents", href: "/docs/agents/" },
			{ label: "Development", href: "/docs/development/" },
		],
	},
	{
		title: "Project",
		links: [
			{ label: "GitHub", href: GITHUB_URL, external: true },
			{ label: "Security policy", href: githubBlob("SECURITY.md"), external: true },
			{ label: "License", href: githubBlob("LICENSE"), external: true },
		],
	},
];

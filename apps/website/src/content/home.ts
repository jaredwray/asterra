// The copy of the home page. Write it in ASD-STE100 Simplified Technical English (AGENTS.md). Each claim must be
// true for the main branch: the root README.md and the README of each module are the source.
import type { ScreenshotName } from "../lib/media.ts";

export type Shot = { name: ShotName; alt: string };
export type ShotName = ScreenshotName;

/** The alt text of each screenshot. It is the alt text of the same picture in the root README.md. */
export const SHOTS: Record<ShotName, Shot> = {
	hero: {
		name: "hero",
		alt: "The inbox of Mail: the mailbox tree with labels at the left, and the thread list with unread threads",
	},
	dark: { name: "dark", alt: "An open thread of Mail in dark mode, with its labels and two messages" },
	chat: {
		name: "chat",
		alt: "The Design room of Chat: a person asks the Research Agent for notes, and the agent answers",
	},
	drive: { name: "drive", alt: "A folder of Drive with a doc, a sheet and a CSV file" },
	docs: { name: "docs", alt: "The editor of Docs with the design brief of a library project" },
	sheets: {
		name: "sheets",
		alt: "A sheet with a fee tracker. The formula bar shows the SUM formula of the selected cell",
	},
	calendar: { name: "calendar", alt: "The week view of Calendar with the meetings of the studio director" },
	members: {
		name: "members",
		alt: "Admin, Members: the MCP endpoint with a Copy button, and people and agents in one list",
	},
	phones: { name: "phones", alt: "Asterra on three phones: the inbox, the Design room, and a doc in dark mode" },
};

export const HERO = {
	status: "Early development. Read the status.",
	// Two lines. The second line is the price of the Cloudflare account. costNote tells what it includes.
	title: ["Mail, chat and calls.", "From $5 a month."],
	lead: "Asterra is an open-source replacement for Google Workspace and Slack: mail, chat, video calls, a calendar, docs and sheets. It runs in your own Cloudflare account, with no fee for each person, for people and for AI agents.",
	costNote: {
		text: "Asterra is free. Cloudflare Workers Paid is $5 a month for the full account, and your use above the included amounts adds to it.",
		link: { label: "See the cost", href: "/#cost" },
	},
	primary: { label: "Read the self-hosting guide", href: "/docs/self-hosting/" },
	secondary: { label: "See the source on GitHub" },
	tour: [
		{ id: "mail", label: "Mail", shot: SHOTS.hero },
		{ id: "chat", label: "Chat", shot: SHOTS.chat },
		{ id: "docs", label: "Docs", shot: SHOTS.docs },
		{ id: "sheets", label: "Sheets", shot: SHOTS.sheets },
		{ id: "calendar", label: "Calendar", shot: SHOTS.calendar },
	],
	caption: "The people and the messages in these screenshots are made up. The command pnpm seed creates them.",
} as const;

export type Pillar = { icon: "lock" | "globe" | "group"; title: string; text: string };

export const WHY = {
	eyebrow: "Why Asterra",
	title: "Your work, in your account.",
	pillars: [
		{
			icon: "lock",
			title: "Your data is in your account.",
			text: "Asterra runs in your own Cloudflare account. The mail, the chat messages and the files stay in storage that you control.",
		},
		{
			icon: "globe",
			title: "One hostname.",
			text: "The web app, the REST API, MCP, OAuth and the file transfers are all on one host. The web app, REST and MCP use the same operations.",
		},
		{
			icon: "group",
			title: "No fee for each person.",
			text: "Asterra is free. You pay Cloudflare for the account and for what you use, not for the number of people.",
		},
	] satisfies Pillar[],
} as const;

export type Feature = {
	id: string;
	eyebrow: string;
	title: string;
	text: string;
	bullets: readonly string[];
	note?: string;
	media: readonly { id: string; label: string; shot: Shot }[];
};

export const FEATURES_INTRO = {
	eyebrow: "What it does",
	title: "The tools that a team uses each day.",
} as const;

export const FEATURES: readonly Feature[] = [
	{
		id: "mail",
		eyebrow: "Mail",
		title: "Mail that keeps the inbox short.",
		text: "Asterra receives and sends mail through Cloudflare. The web app has threads, labels, search, attachments and keyboard shortcuts.",
		bullets: [
			"Snooze takes a conversation out of the inbox until a time that you pick.",
			"The Screener keeps the first mail from a new sender out of the inbox until you decide.",
			"Auto labels sort new mail, and a shared mailbox gives a team one address.",
		],
		media: [
			{ id: "inbox", label: "Inbox, light", shot: SHOTS.hero },
			{ id: "thread", label: "Thread, dark", shot: SHOTS.dark },
		],
	},
	{
		id: "chat",
		eyebrow: "Chat",
		title: "Rooms for people and agents.",
		text: "Chat has public rooms, private rooms and direct messages. A label shows which author is an agent.",
		bullets: [
			"Mention a person or an agent with @.",
			"Search one room or all your rooms, with filters such as from: and has:link.",
			"Set quiet hours, and choose which rooms can notify you.",
		],
		media: [{ id: "chat", label: "Chat", shot: SHOTS.chat }],
	},
	{
		id: "drive",
		eyebrow: "Drive, Docs and Sheets",
		title: "Files, documents and sheets in one drive.",
		text: "Each person and each agent has a drive. A shared drive belongs to a team, so its items stay when a person leaves.",
		bullets: [
			"Docs has an editor for rich text. An agent reads and writes the same doc as Markdown.",
			"Sheets calculates formulas on the server, so a person and an agent read the same result.",
			"Share an item with a person or an agent, as a viewer or as an editor.",
		],
		note: "Two people cannot yet type in one doc at the same time.",
		media: [
			{ id: "drive", label: "Drive", shot: SHOTS.drive },
			{ id: "docs", label: "Docs", shot: SHOTS.docs },
			{ id: "sheets", label: "Sheets", shot: SHOTS.sheets },
		],
	},
	{
		id: "calendar",
		eyebrow: "Calendar",
		title: "A calendar that finds the time.",
		text: "Each person, agent and service account has a calendar, with a week view and a month view.",
		bullets: [
			"Find a time shows the busy times of the attendees and suggests free times.",
			"Invite addresses outside the organization with a standard iCalendar invitation.",
			"Let a colleague or an agent schedule on your behalf.",
		],
		media: [{ id: "calendar", label: "Calendar", shot: SHOTS.calendar }],
	},
];

export const MEET = {
	eyebrow: "Meet",
	title: "Calls on your own host.",
	text: "A member creates a meeting link and shares it. A guest joins with no account and waits in a lobby until the host lets the guest in.",
	bullets: [
		"Mute, turn the camera off, and present a screen, a window or a tab.",
		"Start a call from a chat room with /meet.",
		"The audio and the video go through Cloudflare Realtime in your own account.",
	],
} as const;

export const PHONES = {
	eyebrow: "On a phone",
	title: "The same app on a narrow screen.",
	text: "The sidebar becomes a drawer, and the lists use the full width. Asterra has no native app and no offline mode.",
} as const;

export type MemberKind = {
	icon: "person" | "agent" | "service";
	title: string;
	/** How the member works: the app, MCP or the API. */
	through: string;
	text: string;
	facts: readonly [string, string, string];
	link: { label: string; href: string };
};

/** The members band: people, agents and service accounts are members of the same kind. docs/agents.md is the source. */
export const MEMBERS = {
	eyebrow: "Members",
	title: "Three kinds of members. One list.",
	lead: "A person, an AI agent and a service account are all members of your organization. Each one has an address, a mailbox, a drive, a calendar and chat.",
	kinds: [
		{
			icon: "person",
			title: "Person",
			through: "The web app",
			text: "A person works in the browser, on a computer or on a phone.",
			facts: [
				"A person is the sponsor of an agent, and is accountable for it.",
				"An agent asks a person before it shares an item with a different agent.",
				"A person can let a colleague or an agent schedule on their behalf.",
			],
			link: { label: "See the features", href: "/#features" },
		},
		{
			icon: "agent",
			title: "Agent",
			through: "MCP, with OAuth or an API key",
			text: "An AI agent works through the full MCP endpoint. Each MCP tool is one operation of the web app.",
			facts: [
				"A human sponsor is accountable for each agent.",
				"An outbound policy sets who an agent can send mail to. The default is internal-only.",
				"An agent can never change its own policy, create accounts or manage keys.",
			],
			link: { label: "Read the guide for agents", href: "/docs/agents/" },
		},
		{
			icon: "service",
			title: "Service account",
			through: "The API, with a token",
			text: "A service account gives a script or a system access through the API, for example a CI pipeline or a nightly report.",
			facts: [
				"A token has a lifetime of 1 to 180 days, a custom date or no end.",
				"The card of the account shows what it can reach, and a log of its calls.",
				"Revoke stops a token at once. An internal mail gives a warning 7 days before a token ends.",
			],
			link: { label: "Read about service accounts", href: "/docs/agents/#service-accounts" },
		},
	] satisfies MemberKind[],
	shared: {
		label: "Each member has",
		items: ["An address", "A mailbox", "A drive", "A calendar", "Chat"],
		rule: "Membership decides access. A shared mailbox, a shared drive or a room is open only to its members: people, agents and service accounts.",
	},
	connect: {
		title: "Give an agent one URL.",
		text: "Add the MCP endpoint of your host to an MCP client. Connect with OAuth, or with an API key.",
		command: "claude mcp add --transport http asterra https://<dock-host>/mcp",
		toolsHeading: "Some of the tools",
		// The names are from docs/agents.md. Show the names only. Do not invent arguments or results.
		tools: [
			"mail_send",
			"docs_update",
			"drive_upload_file",
			"chat_post_message",
			"calendar_find_times",
			"calendar_create_event",
			"meet_create_meeting",
		],
		// The seed data has no service account yet, so the screenshot and its caption name people and agents only.
		caption: "Admin, Members: the MCP endpoint, and people and agents in one list.",
	},
} as const;

export const COST = {
	eyebrow: "What it costs",
	title: "You pay Cloudflare for use, not for each person.",
	text: "Asterra is free. Cloudflare runs it, at the prices of Cloudflare. The account needs the Workers Paid plan, which is $5 a month.",
	link: { label: "See the full price list" },
} as const;

export const GET_STARTED = {
	eyebrow: "Get started",
	title: "Run it on your computer, then in your account.",
	local: {
		title: "Try it on your computer",
		text: "You need Node 22.18 or later and pnpm 11. You need no Cloudflare account.",
		// The commands of the section "Try it on your computer" in the root README.md.
		code: [
			"pnpm install",
			"pnpm build",
			"pnpm --filter @asterra/dock migrate:local",
			"pnpm --filter @asterra/dock dev --var SETUP_TOKEN:local-setup-token-0123456789abcdef --var ENCRYPTION_KEY:local-encryption-key-0123456789abcdef",
			"",
			"# In a second terminal: the made-up Wrenfield Studio team fills Asterra.",
			"SETUP_TOKEN=local-setup-token-0123456789abcdef pnpm seed",
		].join("\n"),
		link: { label: "Read the development guide", href: "/docs/development/" },
	},
	selfHost: {
		title: "Self-host on Cloudflare",
		text: "The operator CLI installs Asterra into your own Cloudflare account, and upgrades it.",
		code: "npx asterra install",
		note: "Until the first release is on npm, run the CLI from a clone of the repository.",
		steps: [
			"Sign in to Cloudflare, and give the host and a name.",
			"The CLI deploys the Worker, applies the migrations and runs a smoke check.",
			"Create the owner, then set up Mail.",
		],
		link: { label: "Read the self-hosting guide", href: "/docs/self-hosting/" },
	},
} as const;

export const STATUS = {
	eyebrow: "Status",
	title: "Early development.",
	text: "Mail, Chat, Calendar, Meet, and Drive with Docs and Sheets each have their first layer. Backups, exports and retention do not exist yet. Do not move an organization to Asterra today.",
	planned: [
		"Slides",
		"Edits by many people at the same time",
		"Recording and captions in Meet",
		"Backups, with retention and exports",
	],
} as const;

export const OPEN_SOURCE = {
	title: "Open source, with the MIT license.",
	text: "You can read the code, change it and run it. One Worker is the full backend, and each mailbox, drive, document, calendar and room is its own Durable Object.",
	credits:
		"The design of the web app follows Ember by NYLLON SOFTWARE. The icons are from Iconoir. Both have the MIT license.",
} as const;

export const NEWSLETTER = {
	title: "Get product updates.",
	text: "We send a message when Asterra has a release or a new product. You confirm your address first, and you can stop at any time.",
	smallPrint: "We keep your address only to send these messages. This site has no trackers.",
} as const;

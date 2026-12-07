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
	meet: {
		name: "meet",
		alt: "A design review call in Meet with six people of the studio. Each camera is off, so each tile shows initials",
	},
	members: {
		name: "members",
		alt: "Admin, Members: the MCP endpoint with a Copy button, and people and agents in one list",
	},
	phones: { name: "phones", alt: "Asterra on three phones: the inbox, the Design room, and a doc in dark mode" },
};

export const HERO = {
	status: "Early development. Read the status.",
	// Two lines. The category: one workspace where people and AI agents are both members.
	title: ["People and Agents.", "One Workspace."],
	lead: "Asterra is an open-source replacement for Google Workspace and Slack, where an AI agent is a member with its own mailbox, drive and calendar. Cloudflare runs all of it, in your own account: the app, the storage, the mail and the video calls. It has no fee for each person or agent.",
	note: {
		text: "An agent works through MCP, and a script works through the API, on the same data as the web app.",
		link: { label: "See what an agent can do", href: "/#agents" },
	},
	primary: { label: "Install with one command", href: "/#install" },
	secondary: { label: "See the source on GitHub" },
	tour: [
		{ id: "mail", label: "Mail", shot: SHOTS.hero },
		{ id: "chat", label: "Chat", shot: SHOTS.chat },
		{ id: "docs", label: "Docs", shot: SHOTS.docs },
		{ id: "sheets", label: "Sheets", shot: SHOTS.sheets },
		{ id: "calendar", label: "Calendar", shot: SHOTS.calendar },
		{ id: "meet", label: "Meet", shot: SHOTS.meet },
	],
	caption: "The people and the messages in these screenshots are made up. The command pnpm seed creates them.",
} as const;

export type Pillar = { icon: "lock" | "globe" | "group"; title: string; text: string };

export const WHY = {
	eyebrow: "Why Asterra",
	title: "A workspace that is yours, for each member.",
	pillars: [
		{
			icon: "lock",
			title: "Your data is in your account.",
			text: "All of Asterra runs on Cloudflare, in your own account. The mail, the chat messages, the files and the calls stay in services that you control.",
		},
		{
			icon: "globe",
			title: "One backend for each member.",
			text: "The web app, the API and the MCP endpoint use one backend, on one host. An agent works in the same mailboxes, drives and calendars as a person.",
		},
		{
			icon: "group",
			title: "No fee for each member.",
			text: "Asterra is free. You pay Cloudflare for the account and for what you use, not for the number of people or agents.",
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
			"Auto labels sort new mail, with a Workers AI model through your own AI Gateway.",
			"Focus shows the conversations one at a time. A shared mailbox gives a team one address.",
		],
		media: [
			{ id: "inbox", label: "Inbox, light", shot: SHOTS.hero },
			{ id: "thread", label: "Thread, dark", shot: SHOTS.dark },
		],
	},
	{
		id: "chat",
		eyebrow: "Chat",
		title: "Chat with threads, search and agents.",
		text: "Chat has public rooms, private rooms, direct messages and threads. A label shows which author is an agent.",
		bullets: [
			"Mention a person or an agent with @.",
			"React, pin and save a message. Schedule a message for a later time.",
			"Search one room or all your rooms, with filters such as from: and has:link.",
			"Start a video call in a room with /meet.",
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
	{
		id: "meet",
		eyebrow: "Meet",
		title: "Video calls on your own host.",
		text: "A member creates a meeting link and shares it. A guest joins with no account and waits in a lobby until the host lets the guest in.",
		bullets: [
			"Mute, turn the camera off, and present a screen, a window or a tab.",
			"Start a call from a chat room with /meet.",
			"The audio and the video go through Cloudflare Realtime in your own account.",
			"The messages of a call stay in a private chat room after the call.",
			"An agent can create a meeting and run its lobby.",
		],
		media: [{ id: "meet", label: "Meet", shot: SHOTS.meet }],
	},
];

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
	lead: "A person, an AI agent and a service account are all members of your organization. Each one can have an address, a mailbox, a drive, a calendar and chat. Membership decides access, for all three.",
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
			through: "MCP, with OAuth or an API token",
			text: "An AI agent works through the MCP endpoint. It reads and sends mail, writes docs, books meetings and posts in chat, as a person does in the web app.",
			facts: [
				"A human sponsor is accountable for each agent.",
				"An outbound policy sets who an agent can send mail to. The default is internal-only.",
				"An agent can never change its own policy, create accounts or manage tokens.",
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
		label: "Each member can have",
		items: ["An address", "A mailbox", "A drive", "A calendar", "Chat"],
		rule: "Membership decides access. A shared mailbox, a shared drive or a room is open only to its members: people, agents and service accounts.",
	},
	connect: {
		title: "Give an agent one URL.",
		text: "Add the MCP endpoint of your host to an MCP client. Approve the connection in the browser, or use an API token. The connection only proves who the agent is.",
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

export type DayOneStep = { title: string; parts: readonly (string | { tool: string })[] };

/**
 * What an agent does on day one. Each tool name exists in the registry, and an agent can call it
 * (test/build/home-content.test.ts checks this).
 */
export const DAY_ONE = {
	eyebrow: "Day one",
	title: "What an agent does on day one.",
	lead: "Each step is a real tool of the MCP endpoint. The names are from the guide for agents.",
	steps: [
		{
			title: "Mail",
			parts: [
				"It reads its inbox with ",
				{ tool: "mail_list_threads" },
				", and it answers with ",
				{ tool: "mail_send" },
				". ",
				{ tool: "mail_snooze_threads" },
				" takes a conversation out of the inbox until a time.",
			],
		},
		{
			title: "Calendar and Meet",
			parts: [
				"It finds a free time with ",
				{ tool: "calendar_find_times" },
				", and it books the event with ",
				{ tool: "calendar_create_event" },
				". ",
				{ tool: "meet_create_meeting" },
				" gives it a link, and it runs the lobby with ",
				{ tool: "meet_admit_participant" },
				".",
			],
		},
		{
			title: "Docs and Sheets",
			parts: [
				"It writes a doc as Markdown with ",
				{ tool: "docs_update" },
				". It sets cells with ",
				{ tool: "sheets_update_cells" },
				", and the server calculates the formulas.",
			],
		},
		{
			title: "Chat",
			parts: [
				"It posts in a room with ",
				{ tool: "chat_post_message" },
				". Before it adds a different agent, it asks a person with ",
				{ tool: "chat_request_member" },
				".",
			],
		},
	] satisfies DayOneStep[],
	guardRail:
		"An agent or a service account sends mail only inside your organization until a person changes its outbound policy. It can never change that policy.",
} as const;

export const COST = {
	eyebrow: "What it costs",
	title: "Pay for use, not for people.",
	text: "Asterra has no fee for a person, an agent or a service account. You pay Cloudflare for what your organization uses: storage, requests, mail and calls. For a team, that is a small part of a price for each seat.",
	tableTitle: "A price for each seat, or a price for use.",
	estimateTitle: "The estimate, line by line",
	standardUserTitle: "A standard user",
	includedLine:
		"Everything else stays in the included amounts of Workers Paid. Auto labels with Workers AI are not in the estimate.",
	link: { label: "See the full price list" },
} as const;

/** The parts of an instance. Each one is a real part of apps/dock (README.md, "Built on Cloudflare"). */
export const HOW_IT_RUNS = {
	eyebrow: "How it runs",
	title: "One Worker, in your account.",
	lead: "Asterra uses no runtime service outside Cloudflare. Each mailbox, drive, document, calendar and room is its own Durable Object.",
	clients: ["Browser", "MCP client", "Script (REST)"],
	host: "One hostname, for example dock.example.com",
	worker: { title: "One Worker", text: "The web app, REST, MCP and OAuth" },
	stores: [
		{ title: "Durable Objects", text: "One for each mailbox, drive, doc, calendar and room" },
		{ title: "D1", text: "The directory" },
		{ title: "R2", text: "Files and raw mail" },
		{ title: "Queues", text: "Inbound mail" },
	],
	edges: [
		{ title: "Email Routing and Email Service", text: "Mail in and mail out" },
		{ title: "Realtime", text: "The audio and the video of Meet" },
		{ title: "AI Gateway and Workers AI", text: "Auto labels, with a monthly budget" },
	],
	account: "Your Cloudflare account",
} as const;

/**
 * The install section: what the operator CLI (tools/cli) does. Each step and each command is from
 * tools/cli/README.md. The CLI is not on npm before the first release, so the page says so.
 */
export const INSTALL = {
	eyebrow: "Install",
	title: "One command. Your account.",
	lead: "The operator CLI installs Asterra into your own Cloudflare account, and upgrades it. It uses your Cloudflare login, and no service of the project receives a credential.",
	command: "npx asterra install",
	note: "Until the first release is on npm, run the CLI from a clone of the repository.",
	needsTitle: "You need",
	needs: [
		"A Cloudflare account with the Workers Paid plan",
		"Your domain, as a zone in that account",
		"Node 22 or later",
	],
	stepsTitle: "What install does",
	steps: [
		{
			title: "Sign in",
			text: "It signs you in to Cloudflare with wrangler. On a server, sign in with a code on a different device.",
		},
		{
			title: "Two questions",
			text: "It asks for the host, for example work.example.com, and a name for the instance.",
		},
		{
			title: "Deploy",
			text: "It deploys the Worker, and makes its D1 database, R2 bucket and queues. Their names start with asterra- and the name of the instance.",
		},
		{
			title: "Migrations and secrets",
			text: "It applies the D1 migrations and makes the secrets of the instance. You see each secret one time.",
		},
		{ title: "Smoke check", text: "It sends test requests to the host, and stops if a check fails." },
		{
			title: "Owner",
			text: "You create the owner in the browser or in the terminal. Then the CLI deletes the setup token.",
		},
	],
	dayTwoTitle: "Day two",
	dayTwo: [
		{
			command: "npx asterra upgrade",
			text: "It shows the release notes, checks the schema, applies the migrations and deploys. If the smoke check fails, it rolls back.",
		},
		{
			command: "npx asterra status",
			text: "It shows the running release, the host, the migrations and the names of the secrets.",
		},
		{
			command: "npx asterra rollback",
			text: "It sends the traffic back to the release before. The migrations stay.",
		},
		{
			command: "--yes",
			text: "In CI, set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID, and add --yes. The CLI then asks nothing.",
		},
	],
	link: { label: "Read the self-hosting guide", href: "/docs/self-hosting/" },
	local: {
		title: "Try it on your computer first",
		text: "You need Node 22.18 or later and pnpm 11. You need no Cloudflare account: wrangler simulates each part.",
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
} as const;

export const STATUS = {
	eyebrow: "Status",
	title: "Early development.",
	text: "Mail, Chat, Calendar, Meet, and Drive with Docs and Sheets each have their first layer. The operator CLI backs up an instance and restores the mail, drive and calendar of one person. Exports and retention do not exist yet. Do not move an organization to Asterra today.",
	planned: [
		"Slides",
		"Edits by many people at the same time",
		"Recording and captions in Meet",
		"A restore of a whole instance, with retention and exports",
	],
} as const;

export const OPEN_SOURCE = {
	title: "Open source, with the MIT license.",
	text: "You can read the code, change it and run it. One Worker is the full backend, and each mailbox, drive, document, calendar and room is its own Durable Object.",
	credits:
		"The design of the web app follows Ember by NYLLON SOFTWARE. The icons are from Iconoir. Both have the MIT license.",
} as const;

export const NEWSLETTER = {
	title: "Follow the build.",
	text: "Asterra is in early development, and it changes each week. We send a message when it has a release or a new product. You confirm your address first, and you can stop at any time.",
	smallPrint: "We keep your address only to send these messages. This site has no trackers.",
} as const;

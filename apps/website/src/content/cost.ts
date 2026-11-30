// The price comparison of the home page. The prices of Google Workspace and Slack are the list prices with
// annual billing on their pricing pages on 2026-11-30. The root README.md ("What it costs") has the prices of
// Cloudflare. Update both together.

export const COST_COLUMNS = ["25 people", "100 people"] as const;

export type CostRow = { label: string; values: readonly [string, string]; ours?: boolean };

const ASTERRA = "$60 for Workers Paid, plus use above the included amounts";

export const COST_ROWS: readonly CostRow[] = [
	{ label: "Google Workspace Business Starter and Slack Pro", values: ["$4,275", "$17,100"] },
	{ label: "Google Workspace Business Standard and Slack Business+", values: ["$8,700", "$34,800"] },
	{ label: "Asterra", values: [ASTERRA, ASTERRA], ours: true },
];

export const COST_NOTES: readonly string[] = [
	"The prices are for a year. Google Workspace and Slack prices are the list prices with annual billing in November 2026, for each person, each month: Business Starter $7, Business Standard $14, Slack Pro $7.25 and Slack Business+ $15.",
	"Each agent and each service account in Asterra is a member with no fee.",
	"This is a comparison of the price only. Google Workspace and Slack give more products, more storage and support for that price. Asterra also needs your time to operate it.",
	"Asterra has no measurement yet of the use of one person.",
];

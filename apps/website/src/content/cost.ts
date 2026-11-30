// The price comparison of the home page. The source is the section "What it costs" of the root README.md.
// Update both together.

export const COST_COLUMNS = ["Business Starter", "Business Standard", "Business Plus", "Asterra"] as const;

export type CostRow = { label: string; values: readonly [string, string, string, string] };

const ASTERRA = "$60 for Workers Paid, plus use above the included amounts";

export const COST_ROWS: readonly CostRow[] = [
	{ label: "25 people, for a year", values: ["$2,100", "$4,200", "$6,600", ASTERRA] },
	{ label: "100 people, for a year", values: ["$8,400", "$16,800", "$26,400", ASTERRA] },
];

export const COST_NOTES: readonly string[] = [
	"These prices are those listed in November 2026. Google Workspace is with an annual commitment.",
	"This is a comparison of the price only. Google Workspace gives more products, more storage and support for that price. Asterra also needs your time to operate it.",
	"Asterra has no measurement yet of the use of one person.",
	"The monthly price of Google Workspace without a commitment is 20% higher: $8.40, $16.80 or $26.40.",
];

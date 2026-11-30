// The price comparison of the home page. The prices of Google Workspace and Slack are the list prices with
// annual billing on their pricing pages on 2026-11-30. The Asterra row is the estimate of src/content/estimate.ts.

import { dollars, estimate, PRICES_DATE } from "./estimate.ts";

export const COST_TEAMS = [25, 100] as const;
export const COST_COLUMNS = COST_TEAMS.map((people) => `${people} people`);

/** Google Workspace and Slack, for each person, each month, with annual billing. */
const SEAT = { workspaceStarter: 7, workspaceStandard: 14, slackPro: 7.25, slackBusinessPlus: 15 } as const;

function seats(perPersonMonthly: number): string[] {
	return COST_TEAMS.map((people) => dollars(perPersonMonthly * people * 12));
}

export type CostRow = { label: string; values: readonly string[]; ours?: boolean };

const STARTER_AND_PRO = SEAT.workspaceStarter + SEAT.slackPro;

export const COST_ROWS: readonly CostRow[] = [
	{ label: "Google Workspace Business Starter and Slack Pro", values: seats(STARTER_AND_PRO) },
	{
		label: "Google Workspace Business Standard and Slack Business+",
		values: seats(SEAT.workspaceStandard + SEAT.slackBusinessPlus),
	},
	{
		label: "Asterra, estimate for standard users",
		values: COST_TEAMS.map((people) => dollars(estimate(people).yearly)),
		ours: true,
	},
];

/** The headline of the cost section: the estimate for the first team size against the cheapest seat pair. */
const FIRST_TEAM = COST_TEAMS[0];
const OURS = estimate(FIRST_TEAM).yearly;
const THEIRS = STARTER_AND_PRO * FIRST_TEAM * 12;

export const COST_HEADLINE = {
	value: dollars(OURS),
	label: `a year for ${FIRST_TEAM} standard users, in an estimate`,
	compare: `Google Workspace and Slack: ${dollars(THEIRS)}. That is ${Math.round(THEIRS / OURS)} times the price.`,
};

export const COST_NOTES: readonly string[] = [
	"The prices are for a year. Google Workspace and Slack prices are the list prices with annual billing in November 2026, for each person, each month: Business Starter $7, Business Standard $14, Slack Pro $7.25 and Slack Business+ $15.",
	`The Asterra row is an estimate, not a measurement. It prices the use of standard users with the list prices of Cloudflare on ${PRICES_DATE}. Your use can be different.`,
	"The estimate has no auto labels. When an owner turns them on, Workers AI adds a cost for the mail that the rules do not sort. The monthly budget in Admin › AI limits that cost.",
	"An agent and a service account have no fee. They use the account as a person does, so count a busy agent as one more standard user.",
	"This is a comparison of the price only. Google Workspace and Slack give more products, more storage and support for that price. Asterra also needs your time to operate it.",
];

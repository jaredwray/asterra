// The cost estimate of the home page: the use of a "standard user", priced with the list prices of Cloudflare.
// It is an estimate, not a measurement. It has no auto labels: Workers AI is an extra cost when they are on. Each price is from the Cloudflare pricing page in its comment, read on
// 2026-11-30. Update the prices and the date together.

export const PRICES_DATE = "30 November 2026";

/** List prices on the Workers Paid plan, in USD. "included" is the amount in each month at no charge. */
export const PRICES = {
	// https://developers.cloudflare.com/workers/platform/pricing/
	workersPaid: 5,
	workerRequests: { included: 10_000_000, perMillion: 0.3 },
	workerCpuMs: { included: 30_000_000, perMillion: 0.02 },
	doRequests: { included: 1_000_000, perMillion: 0.15 },
	doDurationGbS: { included: 400_000, perMillion: 12.5 },
	doStorageGb: { included: 5, perGb: 0.2 },
	doRowsWritten: { included: 50_000_000, perMillion: 1 },
	queueOperations: { included: 1_000_000, perMillion: 0.4 },
	// https://developers.cloudflare.com/r2/pricing/
	r2StorageGb: { included: 10, perGb: 0.015 },
	r2ClassA: { included: 1_000_000, perMillion: 4.5 },
	r2ClassB: { included: 10_000_000, perMillion: 0.36 },
	// https://developers.cloudflare.com/email-service/platform/pricing/ (inbound mail has no charge)
	emailsSent: { included: 3_000, perThousand: 0.35 },
	// https://developers.cloudflare.com/realtime/sfu/pricing/
	realtimeEgressGb: { included: 1_000, perGb: 0.05 },
} as const;

/** The memory that Cloudflare bills for each active Durable Object. */
const DO_MEMORY_GB = 0.125;
const WORKING_DAYS_A_MONTH = 21;

/** The use of one standard user in one month (except where the name says a year). */
export const STANDARD_USER = {
	storedGb: 10,
	// Email Service bills one send for each outside recipient, so the unit is a send to one outside address. Mail
	// to an address of the organization does not go through Email Service.
	emailsSentAYear: 1_000,
	emailsReceivedAYear: 5_000,
	workerRequests: 50_000,
	cpuMsEachRequest: 5,
	doRequests: 50_000,
	// The mailbox, the drive and the room list of a user are three Durable Objects. One user works about 4 hours
	// a day, and one object at a time handles a request, so the objects take turns. Each object also stays in
	// memory for a short time after its last request. So the estimate counts 8 object-hours each working day,
	// in total for the three objects.
	doObjectHoursEachWorkingDay: 8,
	doStorageGb: 0.5,
	doRowsWritten: 200_000,
	r2ClassA: 5_000,
	r2ClassB: 50_000,
	callHours: 4,
	callEgressGbEachHour: 1,
} as const;

/** The standard user in words, for the page. Keep it in step with STANDARD_USER. */
export const STANDARD_USER_TEXT: readonly string[] = [
	"10 GB of mail and files",
	"1,000 sends to outside addresses and 5,000 received emails a year",
	"50,000 requests a month, from the web app and its agents",
	"Its mailbox, drive and rooms active 8 hours each working day, in total",
	"4 hours of video calls a month",
];

export type EstimateLine = { label: string; monthly: number };
export type Estimate = { people: number; lines: EstimateLine[]; monthly: number; yearly: number };

function over(used: number, included: number): number {
	return Math.max(0, used - included);
}

/** The monthly and yearly Cloudflare cost for a number of standard users. */
export function estimate(people: number): Estimate {
	const u = STANDARD_USER;
	const p = PRICES;
	const doGbS = u.doObjectHoursEachWorkingDay * 3600 * WORKING_DAYS_A_MONTH * DO_MEMORY_GB * people;
	// Each received message is one write, one read and one acknowledgement on the queue of inbound mail.
	const queueOps = ((u.emailsReceivedAYear * 3) / 12) * people;
	const lines: EstimateLine[] = [
		{ label: "Workers Paid", monthly: p.workersPaid },
		{
			label: "Worker requests",
			monthly: (over(u.workerRequests * people, p.workerRequests.included) / 1e6) * p.workerRequests.perMillion,
		},
		{
			label: "Worker CPU time",
			monthly:
				(over(u.workerRequests * u.cpuMsEachRequest * people, p.workerCpuMs.included) / 1e6) * p.workerCpuMs.perMillion,
		},
		{
			label: "Durable Objects requests",
			monthly: (over(u.doRequests * people, p.doRequests.included) / 1e6) * p.doRequests.perMillion,
		},
		{
			label: "Durable Objects time",
			monthly: (over(doGbS, p.doDurationGbS.included) / 1e6) * p.doDurationGbS.perMillion,
		},
		{
			label: "Durable Objects storage",
			monthly: over(u.doStorageGb * people, p.doStorageGb.included) * p.doStorageGb.perGb,
		},
		{
			label: "Durable Objects rows written",
			monthly: (over(u.doRowsWritten * people, p.doRowsWritten.included) / 1e6) * p.doRowsWritten.perMillion,
		},
		{ label: "R2 storage", monthly: over(u.storedGb * people, p.r2StorageGb.included) * p.r2StorageGb.perGb },
		{
			label: "R2 operations",
			monthly:
				(over(u.r2ClassA * people, p.r2ClassA.included) / 1e6) * p.r2ClassA.perMillion +
				(over(u.r2ClassB * people, p.r2ClassB.included) / 1e6) * p.r2ClassB.perMillion,
		},
		{
			label: "Email sent",
			monthly: (over((u.emailsSentAYear / 12) * people, p.emailsSent.included) / 1000) * p.emailsSent.perThousand,
		},
		{ label: "Queues", monthly: (over(queueOps, p.queueOperations.included) / 1e6) * p.queueOperations.perMillion },
		{
			label: "Realtime (Meet)",
			monthly:
				over(u.callHours * u.callEgressGbEachHour * people, p.realtimeEgressGb.included) * p.realtimeEgressGb.perGb,
		},
	];
	const monthly = lines.reduce((sum, line) => sum + line.monthly, 0);
	return { people, lines, monthly, yearly: monthly * 12 };
}

/** Whole dollars, with thousands separators. */
export function dollars(value: number): string {
	return `$${Math.round(value).toLocaleString("en-US")}`;
}

/** Dollars and cents, for the lines of a monthly estimate. */
export function cents(value: number): string {
	return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

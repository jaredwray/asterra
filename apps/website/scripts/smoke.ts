// The smoke check of a deployed website: node scripts/smoke.ts https://dev.asterra.org
// It sends no mail: the subscribe check uses an address that the API refuses.
// A new custom domain needs time for its certificate, so each check retries for 90 seconds.

const base = process.argv[2];
if (!base) {
	console.error("Usage: node scripts/smoke.ts <site URL>");
	process.exit(2);
}

type Check = { name: string; run: () => Promise<string | null> };

async function expectPage(path: string, contentType: string, text?: string): Promise<string | null> {
	const response = await fetch(new URL(path, base), { redirect: "manual" });
	if (response.status !== 200) return `${path}: status ${response.status}`;
	const type = response.headers.get("content-type") ?? "";
	if (!type.includes(contentType)) return `${path}: content type ${type}`;
	const body = await response.text();
	if (text && !body.includes(text)) return `${path}: the body does not contain "${text}"`;
	return null;
}

const checks: Check[] = [
	{ name: "home page", run: () => expectPage("/", "text/html", "Asterra") },
	{ name: "docs", run: () => expectPage("/docs/", "text/html", "Asterra") },
	{ name: "changelog", run: () => expectPage("/changelog/", "text/html", "Asterra") },
	// The README of the npm package shows this file.
	{ name: "logo", run: () => expectPage("/logo.png", "image/png") },
	{ name: "download page", run: () => expectPage("/download", "text/html", "Asterra") },
	{
		// The update route answers from the bundled manifest: 204 (no update) or 200 (an update), never a page.
		name: "update route",
		run: async () => {
			const response = await fetch(new URL("/download/update/stable/linux/x86_64/deb/0.0.1?b=0", base));
			if (response.status === 204 || response.status === 200) return null;
			return `update route: status ${response.status}`;
		},
	},
	{ name: "newsletter config", run: () => expectPage("/api/newsletter/config", "application/json") },
	{
		// 400 invalid_email proves that the route runs, that CRON_SECRET is set (else 503) and that the
		// request reaches validation. It writes nothing to D1 and sends no mail.
		name: "newsletter subscribe",
		run: async () => {
			const response = await fetch(new URL("/api/newsletter/subscribe", base), {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ email: "not-an-address" }),
			});
			const body = (await response.json().catch(() => ({}))) as { error?: string };
			if (response.status === 400 && body.error === "invalid_email") return null;
			return `subscribe: status ${response.status}, error ${body.error ?? "none"}`;
		},
	},
];

const deadline = Date.now() + 90_000;
let failures: string[] = [];
do {
	failures = [];
	for (const check of checks) {
		try {
			const problem = await check.run();
			if (problem) failures.push(problem);
		} catch (cause) {
			failures.push(`${check.name}: ${cause instanceof Error ? cause.message : String(cause)}`);
		}
	}
	if (failures.length === 0) break;
	await new Promise((resolve) => setTimeout(resolve, 5_000));
} while (Date.now() < deadline);

if (failures.length > 0) {
	console.error(`Smoke check of ${base} failed:\n- ${failures.join("\n- ")}`);
	process.exit(1);
}
console.log(`Smoke check of ${base} passed: ${checks.map((check) => check.name).join(", ")}.`);

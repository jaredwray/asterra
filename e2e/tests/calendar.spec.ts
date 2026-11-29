import { type BrowserContext, expect, type Locator, type Page, test } from "@playwright/test";
import { signIn, unique } from "../support/chat.ts";
import { BASE_URL } from "../support/server.ts";

const JSON_HEADERS = { origin: BASE_URL, "content-type": "application/json" };

// The browser is in New York, so the test also proves that the page sends the time zone and the instants of
// its clock. The tests share the calendar of one seed person: each one uses its own far week and its own title.
test.use({ timezoneId: "America/New_York" });

/**
 * A random day of a month in a far year, so no other test and no seed event uses it. An event that a failed
 * run left is almost never on the same day.
 */
function farDay(month: "01" | "02"): string {
	const year = 2090 + Math.floor(Math.random() * 10);
	const day = 1 + Math.floor(Math.random() * 28);
	return `${year}-${month}-${String(day).padStart(2, "0")}`;
}

/** The day after a date in YYYY-MM-DD form. */
function nextDay(day: string): string {
	return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

interface ApiEvent {
	id: string;
	title: string;
	location: string;
	when: { kind: string; start?: string; end?: string; time_zone?: string; start_date?: string; end_date?: string };
}

/** The events of one day in New York that have a title of this test, from the server. */
async function eventsOn(context: BrowserContext, day: string, title: string): Promise<ApiEvent[]> {
	const params = new URLSearchParams({
		time_min: `${day}T00:00:00-05:00`,
		time_max: `${day}T23:59:59-05:00`,
		time_zone: "America/New_York",
	});
	const response = await context.request.get(`/api/v1/calendar/events?${params}`);
	expect(response.ok(), await response.text()).toBe(true);
	return ((await response.json()) as { events: ApiEvent[] }).events.filter((event) => event.title.startsWith(title));
}

test("a person adds, changes and deletes an event in the week and the month views", async ({ browser }) => {
	const context = await signIn(browser, "meiling");
	try {
		const page = await context.newPage();
		await page.goto("/");
		await page.getByRole("navigation", { name: "Products" }).getByRole("link", { name: "Calendar" }).click();
		await expect(page).toHaveURL(/\/calendar$/);
		await expect(page.getByRole("heading", { name: "Calendar", level: 1 })).toBeVisible();

		const day = farDay("01");
		const title = unique("Lighting review");
		await page.goto(`/calendar/week/${day}`);
		await page.getByRole("button", { name: "New event" }).click();
		const dialog = page.getByRole("dialog", { name: "New event" });
		await dialog.getByLabel("Title").fill(title);
		await dialog.getByLabel("Start date").fill(day);
		await dialog.getByLabel("Start time").fill("10:00");
		await dialog.getByLabel("End date").fill(day);
		await dialog.getByLabel("End time").fill("11:30");
		await dialog.getByLabel("Location").fill("Studio floor");
		await expect(dialog.getByText("Times are in America/New_York.")).toBeVisible();
		await dialog.getByRole("button", { name: "Save" }).click();
		await expect(page.getByText("Event added.")).toBeVisible();
		await expect(dialog).toBeHidden();

		const event = page.getByRole("button", { name: `${title}, 10:00 AM – 11:30 AM, Studio floor` });
		await expect(event).toBeVisible();
		// The server has the instants of the clock of New York, in UTC, with the zone of the browser.
		const stored = await eventsOn(context, day, title);
		expect(stored).toHaveLength(1);
		expect(stored[0]).toMatchObject({
			title,
			location: "Studio floor",
			when: {
				kind: "timed",
				start: `${day}T15:00:00.000Z`,
				end: `${day}T16:30:00.000Z`,
				time_zone: "America/New_York",
			},
		});

		// The month view shows the same event on its day.
		await page.getByRole("navigation", { name: "Calendar view" }).getByRole("link", { name: "Month" }).click();
		await expect(page).toHaveURL(new RegExp(`/calendar/month/${day}$`));
		const cell = page.getByRole("region", { name: new RegExp(`January ${Number(day.slice(8))}, ${day.slice(0, 4)}`) });
		await expect(cell.getByRole("button", { name: new RegExp(title) })).toBeVisible();

		// A change of the title stays after a reload.
		await cell.getByRole("button", { name: new RegExp(title) }).click();
		const edit = page.getByRole("dialog", { name: "Edit event" });
		await expect(edit.getByLabel("Start time")).toHaveValue("10:00");
		await edit.getByLabel("Title").fill(`${title} (moved)`);
		await edit.getByRole("button", { name: "Save" }).click();
		await expect(page.getByText("Event saved.")).toBeVisible();
		await page.reload();
		await expect(cell.getByRole("button", { name: new RegExp(`${title} \\(moved\\)`) })).toBeVisible();

		// Delete asks first. Cancel goes back to the form, and Delete removes the event.
		await cell.getByRole("button", { name: new RegExp(title) }).click();
		await page.getByRole("dialog", { name: "Edit event" }).getByRole("button", { name: "Delete" }).click();
		const confirm = page.getByRole("dialog", { name: "Delete this event?" });
		await confirm.getByRole("button", { name: "Cancel" }).click();
		await expect(page.getByRole("dialog", { name: "Edit event" })).toBeVisible();
		await page.getByRole("dialog", { name: "Edit event" }).getByRole("button", { name: "Delete" }).click();
		await page.getByRole("dialog", { name: "Delete this event?" }).getByRole("button", { name: "Delete" }).click();
		await expect(page.getByText("Event deleted.")).toBeVisible();
		await expect(cell.getByRole("button", { name: new RegExp(title) })).toBeHidden();
		expect(await eventsOn(context, day, title)).toEqual([]);
	} finally {
		await context.close();
	}
});

/** The name of the region of a day in the week view, for example Tuesday, January 6, 2093. */
function dayName(day: string): string {
	return new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", {
		weekday: "long",
		month: "long",
		day: "numeric",
		year: "numeric",
		timeZone: "UTC",
	});
}

/** One hour of the grid of the week view has this height, in pixels. */
const HOUR_PX = 48;

/** Moves the lower edge of an event of the week view down or up by some minutes, and holds it there. */
async function dragLowerEdge(page: Page, event: Locator, minutes: number) {
	const box = await event.boundingBox();
	if (!box) throw new Error("The event is not on the page.");
	const x = box.x + box.width / 2;
	const y = box.y + box.height - 2;
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.mouse.move(x, y + (minutes / 60) * HOUR_PX, { steps: 6 });
}

test("a drag across free time adds an event for that time, and a drag of the lower edge changes the end", async ({
	browser,
}) => {
	const context = await signIn(browser, "meiling");
	const day = farDay("01");
	const title = unique("Fitting");
	try {
		const page = await context.newPage();
		await page.goto(`/calendar/week/${day}`);
		const column = page.getByRole("region", { name: dayName(day), exact: true });
		const box = await column.boundingBox();
		if (!box) throw new Error("The day is not on the page.");
		const x = box.x + box.width / 2;
		// The top of the column is 00:00.
		const yAt = (hour: number, minute = 0) => box.y + (hour + minute / 60) * HOUR_PX;

		// A drag from 9:05 to 10:20 goes across the steps from 9:00 to 10:30. The grid shows that time.
		await page.mouse.move(x, yAt(9, 5));
		await page.mouse.down();
		await page.mouse.move(x, yAt(10, 20), { steps: 6 });
		await expect(column.getByText("9:00 AM – 10:30 AM")).toBeVisible();
		// Escape stops the drag, and no dialog opens.
		await page.keyboard.press("Escape");
		await expect(column.getByText("9:00 AM – 10:30 AM")).toBeHidden();
		await page.mouse.up();
		await expect(page.getByRole("dialog")).toHaveCount(0);

		// The same drag, to its end: the dialog opens with the time of the drag.
		await page.mouse.move(x, yAt(9, 5));
		await page.mouse.down();
		await page.mouse.move(x, yAt(10, 20), { steps: 6 });
		await page.mouse.up();
		const dialog = page.getByRole("dialog", { name: "New event" });
		await expect(dialog.getByLabel("Start date")).toHaveValue(day);
		await expect(dialog.getByLabel("Start time")).toHaveValue("09:00");
		await expect(dialog.getByLabel("End time")).toHaveValue("10:30");
		await dialog.getByLabel("Title").fill(title);
		await dialog.getByRole("button", { name: "Save" }).click();
		await expect(page.getByText("Event added.")).toBeVisible();
		const event = page.getByRole("button", { name: `${title}, 9:00 AM – 10:30 AM` });
		await expect(event).toBeVisible();

		// After a drag, a click on a free hour still opens one hour from that hour.
		await page.mouse.click(x, yAt(13, 40));
		await expect(dialog.getByLabel("Start time")).toHaveValue("13:00");
		await expect(dialog.getByLabel("End time")).toHaveValue("14:00");
		await dialog.getByRole("button", { name: "Cancel" }).click();

		// A drag of the lower edge by 45 minutes. The event shows its new end during the drag, and the release saves it.
		await dragLowerEdge(page, event, 45);
		await expect(column.getByText("9:00 AM – 11:15 AM")).toBeVisible();
		await page.mouse.up();
		await expect(page.getByText("Event saved.")).toBeVisible();
		await expect(page.getByRole("button", { name: `${title}, 9:00 AM – 11:15 AM` })).toBeVisible();
		await expect(page.getByRole("dialog")).toHaveCount(0);
		const stored = await eventsOn(context, day, title);
		expect(stored).toHaveLength(1);
		expect(stored[0]?.when).toMatchObject({ start: `${day}T14:00:00.000Z`, end: `${day}T16:15:00.000Z` });

		// A drag up makes the event shorter. The new end stays after a reload.
		await dragLowerEdge(page, page.getByRole("button", { name: `${title}, 9:00 AM – 11:15 AM` }), -90);
		await page.mouse.up();
		await expect(page.getByRole("button", { name: `${title}, 9:00 AM – 9:45 AM` })).toBeVisible();
		await expect.poll(async () => (await eventsOn(context, day, title))[0]?.when.end).toBe(`${day}T14:45:00.000Z`);
		await page.reload();
		await expect(page.getByRole("button", { name: `${title}, 9:00 AM – 9:45 AM` })).toBeVisible();
	} finally {
		for (const event of await eventsOn(context, day, title)) {
			await context.request.delete(`/api/v1/calendar/events/${event.id}`, { headers: JSON_HEADERS, data: {} });
		}
		await context.close();
	}
});

test("a drag of the lower edge of one occurrence asks which events, and changes only that occurrence", async ({
	browser,
}) => {
	const context = await signIn(browser, "meiling");
	let eventId: string | null = null;
	try {
		const day = farDay("02");
		const next = nextDay(day);
		const title = unique("Stand-up");
		const response = await context.request.post("/api/v1/calendar/events", {
			headers: JSON_HEADERS,
			data: {
				title,
				when: {
					kind: "timed",
					start: `${day}T09:00:00-05:00`,
					end: `${day}T10:00:00-05:00`,
					time_zone: "America/New_York",
				},
				recurrence: { frequency: "daily", count: 3 },
			},
		});
		expect(response.ok(), await response.text()).toBe(true);
		eventId = ((await response.json()) as { event: ApiEvent }).event.id;
		const endOn = async (date: string) => (await eventsOn(context, date, title))[0]?.when.end;

		const page = await context.newPage();
		// The week of the second occurrence. The first occurrence can be in the week before.
		await page.goto(`/calendar/week/${next}`);
		const column = page.getByRole("region", { name: dayName(next), exact: true });
		const event = column.getByRole("button", { name: new RegExp(`^${title}, 9:00 AM – 10:00 AM`) });

		// Cancel in the question puts the event back, and the server has no change.
		await dragLowerEdge(page, event, 30);
		await page.mouse.up();
		const change = page.getByRole("dialog", { name: "Change a repeated event" });
		await expect(change.getByLabel("This event")).toBeChecked();
		await expect(column.getByRole("button", { name: new RegExp(`^${title}, 9:00 AM – 10:30 AM`) })).toBeVisible();
		await change.getByRole("button", { name: "Cancel" }).click();
		await expect(event).toBeVisible();
		expect(await endOn(next)).toBe(`${next}T15:00:00.000Z`);

		// This event: only the second occurrence gets the new end.
		await dragLowerEdge(page, event, 30);
		await page.mouse.up();
		await change.getByRole("button", { name: "Change" }).click();
		await expect(page.getByText("Event saved.")).toBeVisible();
		await expect(column.getByRole("button", { name: new RegExp(`^${title}, 9:00 AM – 10:30 AM`) })).toBeVisible();
		expect(await endOn(next)).toBe(`${next}T15:30:00.000Z`);
		expect(await endOn(day)).toBe(`${day}T15:00:00.000Z`);
		expect(await endOn(nextDay(next))).toBe(`${nextDay(next)}T15:00:00.000Z`);
	} finally {
		if (eventId) {
			await context.request.delete(`/api/v1/calendar/events/${eventId}`, { headers: JSON_HEADERS, data: {} });
		}
		await context.close();
	}
});

test("a resize that ends after a change of week loads the week on the page, not the week of the resize", async ({
	browser,
}) => {
	const context = await signIn(browser, "meiling");
	const ids: string[] = [];
	try {
		const day = farDay("01");
		const later = new Date(Date.parse(`${day}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
		const title = unique("Walkthrough");
		for (const date of [day, later]) {
			const response = await context.request.post("/api/v1/calendar/events", {
				headers: JSON_HEADERS,
				data: {
					title: `${title} ${date}`,
					when: {
						kind: "timed",
						start: `${date}T09:00:00-05:00`,
						end: `${date}T10:00:00-05:00`,
						time_zone: "America/New_York",
					},
				},
			});
			expect(response.ok(), await response.text()).toBe(true);
			ids.push(((await response.json()) as { event: ApiEvent }).event.id);
		}

		const page = await context.newPage();
		// The start of each range of events that the page reads.
		const ranges: string[] = [];
		page.on("request", (request) => {
			const url = new URL(request.url());
			if (request.method() === "GET" && url.pathname === "/api/v1/calendar/events") {
				ranges.push(url.searchParams.get("time_min") ?? "");
			}
		});
		// The answer to the resize waits until the test lets it go.
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		await page.route(`**/api/v1/calendar/events/${ids[0]}`, async (route) => {
			if (route.request().method() === "POST") await held;
			await route.continue();
		});

		await page.goto(`/calendar/week/${day}`);
		await dragLowerEdge(page, page.getByRole("button", { name: new RegExp(`^${title} ${day}, 9:00 AM`) }), 30);
		await page.mouse.up();
		await page.getByRole("link", { name: "Next week" }).click();
		const next = page.getByRole("button", { name: new RegExp(`^${title} ${later}, 9:00 AM`) });
		await expect(next).toBeVisible();
		const shown = ranges.at(-1);
		const before = ranges.length;

		release();
		await expect(page.getByText("Event saved.")).toBeVisible();
		// The load after the resize is a load of the week on the page.
		await expect.poll(() => ranges.length).toBeGreaterThan(before);
		expect(ranges.slice(before).every((range) => range === shown)).toBe(true);
		await expect(next).toBeVisible();
		expect((await eventsOn(context, day, title))[0]?.when.end).toBe(`${day}T15:30:00.000Z`);
	} finally {
		for (const id of ids) {
			await context.request.delete(`/api/v1/calendar/events/${id}`, { headers: JSON_HEADERS, data: {} });
		}
		await context.close();
	}
});

test("a phone shows the days with events as a list, and an all-day event on its own day", async ({ browser }) => {
	const context = await signIn(browser, "meiling");
	let eventId: string | null = null;
	try {
		const day = farDay("02");
		const title = unique("Fabric delivery");
		const response = await context.request.post("/api/v1/calendar/events", {
			headers: JSON_HEADERS,
			data: { title, when: { kind: "all_day", start_date: day, end_date: nextDay(day) } },
		});
		expect(response.ok(), await response.text()).toBe(true);
		eventId = ((await response.json()) as { event: ApiEvent }).event.id;

		const page = await context.newPage();
		await page.setViewportSize({ width: 390, height: 800 });
		await page.goto(`/calendar/week/${day}`);
		await expect(page.getByRole("heading", { name: dayName(day), level: 2 })).toBeVisible();
		await page.getByRole("button", { name: `${title}, All day` }).click();
		const edit = page.getByRole("dialog", { name: "Edit event" });
		await expect(edit.getByLabel("All day")).toBeChecked();
		await expect(edit.getByLabel("Last day")).toHaveValue(day);
		await edit.getByRole("button", { name: "Cancel" }).click();

		// The page has no horizontal scroll at the width of a phone.
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
	} finally {
		// The delete also runs after a failed step, so the event does not stay in the shared calendar.
		if (eventId) {
			await context.request.delete(`/api/v1/calendar/events/${eventId}`, { headers: JSON_HEADERS, data: {} });
		}
		await context.close();
	}
});

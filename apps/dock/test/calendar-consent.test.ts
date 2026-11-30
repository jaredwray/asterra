import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type ApiError, CALENDAR_LIMITS, type CalendarChange, type InputOf } from "@asterra/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { type Actor, api, callTool, codeOf, createActor, PASSWORD, seedOrg, settleCalendars } from "./helpers.ts";

// The invitations of a delegate (jaredwray/soldock#242): each copy names the delegate that sent it, an agent delegate
// adds a limited number of attendees to the calendar of one person, and an attendee removes a copy. A tombstone
// stops the later states of the organizer, so the copy comes back only for a new invitation.

let owner: Actor;
let ada: Actor;
let bot: Actor;
let grace: Actor;
let hank: Actor;

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
	grace = await createActor(owner, {
		kind: "human",
		display_name: "Grace Hopper",
		address: "grace@dock.test",
		password: PASSWORD,
	});
	hank = await createActor(owner, {
		kind: "human",
		display_name: "Hank Pym",
		address: "hank@dock.test",
		password: PASSWORD,
	});
});

const calendarStub = (id: string) => env.CALENDAR.get(env.CALENDAR.idFromName(id));

const DAY = { time_min: "2030-03-04T00:00:00Z", time_max: "2030-03-05T00:00:00Z" } as const;

const meeting = (
	title: string,
	extra: Partial<InputOf<"calendar.create_event">> = {},
): InputOf<"calendar.create_event"> => ({
	title,
	when: { kind: "timed", start: "2030-03-04T10:00:00Z", end: "2030-03-04T11:00:00Z", time_zone: "UTC" },
	...extra,
});

/** The cursor of now in the feed of an actor. */
async function head(actor: Actor): Promise<string> {
	return (await actor.call("calendar.list_changes", {})).cursor;
}

/** The changes after a cursor, as `type` and `actor_id`. */
async function changesAfter(actor: Actor, cursor: string): Promise<Pick<CalendarChange, "type" | "actor_id">[]> {
	const page = await actor.call("calendar.list_changes", { cursor });
	return page.changes.map(({ type, actor_id }) => ({ type, actor_id }));
}

/** Adds a count of attendees to the limit of an agent in a calendar, as earlier calls would. */
async function spend(calendarId: string, actorId: string, n: number, agoMs: number): Promise<void> {
	await runInDurableObject(calendarStub(calendarId), (_instance, state) => {
		state.storage.sql.exec(
			"INSERT INTO delegate_invites (actor_id, at, n) VALUES (?, ?, ?)",
			actorId,
			Date.now() - agoMs,
			n,
		);
	});
}

/** A key of a person with these scopes only. */
async function narrowKey(actor: Actor, scopes: InputOf<"account.create_api_key">["scopes"]) {
	return api((await actor.call("account.create_api_key", { label: "narrow", scopes })).api_key.secret);
}

describe("the mark of the sender", () => {
	it("names the agent on the copy of each attendee that it invited, through REST and MCP, after later states too", async () => {
		await ada.call("calendar.set_grant", { principal_id: bot.id, access: "schedule" });
		const { event } = await bot.call("calendar.create_event", {
			...meeting("Kickoff"),
			calendar_id: ada.id,
			attendee_ids: [grace.id],
		});
		await settleCalendars(ada.id, grace.id);
		const mark = { principal_id: bot.id, display_name: "Billing Bot", kind: "agent" };
		expect((await grace.call("calendar.get_event", { event_id: event.id })).event).toMatchObject({
			role: "attendee",
			organizer: { principal_id: ada.id },
			created_by: null,
			sent_by: mark,
		});
		const tool = await callTool(grace.key, "calendar_get_event", { event_id: event.id });
		expect(tool.isError).toBeUndefined();
		expect(tool.structuredContent).toMatchObject({ event: { sent_by: mark } });
		// The organizer sees `created_by`. The mark is for an attendee.
		expect((await ada.call("calendar.get_event", { event_id: event.id })).event).toMatchObject({
			created_by: bot.id,
			sent_by: null,
		});

		// Ada invites Hank herself: his copy has no mark, and the mark of Grace stays.
		await ada.call("calendar.update_event", { event_id: event.id, attendee_ids: [grace.id, hank.id] });
		// A later change of the agent and a response of Grace send new states. Each state keeps the mark.
		await bot.call("calendar.update_event", { event_id: event.id, calendar_id: ada.id, title: "Kickoff v2" });
		await settleCalendars(ada.id, grace.id, hank.id);
		await grace.call("calendar.respond_to_event", { event_id: event.id, response: "accepted" });
		await settleCalendars(ada.id, grace.id, hank.id);
		expect((await grace.call("calendar.get_event", { event_id: event.id })).event).toMatchObject({
			title: "Kickoff v2",
			my_response: "accepted",
			sent_by: mark,
		});
		expect((await hank.call("calendar.get_event", { event_id: event.id })).event).toMatchObject({
			title: "Kickoff v2",
			sent_by: null,
		});
	});

	it("names a person delegate as a person, and hides the mark from a delegate of the attendee", async () => {
		await ada.call("calendar.set_grant", { principal_id: grace.id, access: "schedule" });
		const { event } = await grace.call("calendar.create_event", {
			...meeting("Review"),
			calendar_id: ada.id,
			attendee_ids: [hank.id],
		});
		await settleCalendars(ada.id, hank.id);
		expect((await hank.call("calendar.get_event", { event_id: event.id })).event.sent_by).toEqual({
			principal_id: grace.id,
			display_name: "Grace Hopper",
			kind: "human",
		});
		// A delegate of Hank does not learn who invites Hank.
		await hank.call("calendar.set_grant", { principal_id: bot.id, access: "schedule" });
		const { events } = await bot.call("calendar.list_events", { ...DAY, calendar_id: hank.id });
		expect(events).toEqual([expect.objectContaining({ id: event.id, redacted: true, sent_by: null })]);
	});
});

describe("the limit of an agent delegate", () => {
	it("refuses more attendees than the limit of one hour, for each calendar and agent only", async () => {
		const helper = await createActor(owner, {
			kind: "agent",
			display_name: "Helper",
			address: "helper@dock.test",
			sponsor_id: ada.id,
		});
		await ada.call("calendar.set_grant", { principal_id: bot.id, access: "schedule" });
		await ada.call("calendar.set_grant", { principal_id: helper.id, access: "schedule" });
		await ada.call("calendar.set_grant", { principal_id: grace.id, access: "schedule" });
		await grace.call("calendar.set_grant", { principal_id: bot.id, access: "schedule" });
		const invite = { calendar_id: ada.id, attendee_ids: [grace.id] };
		const { event: first } = await bot.call("calendar.create_event", {
			...meeting("First", invite),
			idempotency_key: "first",
		});
		// The real call counted 1. Earlier calls of this hour count the rest, up to one below the limit.
		await spend(ada.id, bot.id, CALENDAR_LIMITS.delegateInvitesPerHourDefault - 2, 60_000);
		const { event: last } = await bot.call("calendar.create_event", meeting("Last", invite));

		expect(await codeOf(bot.call("calendar.create_event", meeting("One more", invite)))).toBe("rate_limited");
		const refused = await callTool(bot.key, "calendar_create_event", { ...meeting("One more"), ...invite });
		expect(refused.isError).toBe(true);
		expect(JSON.parse(refused.content[0]?.text ?? "{}")).toMatchObject({
			code: "rate_limited",
			message: `An agent can add at most ${CALENDAR_LIMITS.delegateInvitesPerHourDefault} attendees in one hour to the calendar of one person. Try again in 59 minutes at the earliest.`,
		});
		const update = { event_id: last.id, calendar_id: ada.id };
		expect(await codeOf(bot.call("calendar.update_event", { ...update, attendee_ids: [grace.id, hank.id] }))).toBe(
			"rate_limited",
		);
		expect((await ada.call("calendar.list_events", DAY)).events.map((entry) => [entry.title, entry.revision])).toEqual([
			["First", 1],
			["Last", 1],
		]);

		// A change that adds no attendee, an event without attendees and a retry with the same key still pass.
		await bot.call("calendar.update_event", { ...update, title: "Last v2", attendee_ids: [] });
		await bot.call("calendar.create_event", meeting("Alone", { calendar_id: ada.id }));
		expect(
			(await bot.call("calendar.create_event", { ...meeting("First", invite), idempotency_key: "first" })).event.id,
		).toBe(first.id);
		// A different agent, the same agent in a different calendar, the owner and a person delegate have their own
		// count or no limit. The owner and the person delegate have a full count of one day, so a limit would refuse them.
		await spend(ada.id, ada.id, CALENDAR_LIMITS.delegateInvitesPerDayDefault, 60_000);
		await spend(ada.id, grace.id, CALENDAR_LIMITS.delegateInvitesPerDayDefault, 60_000);
		await helper.call("calendar.create_event", meeting("Helper", invite));
		await bot.call("calendar.create_event", meeting("For Grace", { calendar_id: grace.id, attendee_ids: [hank.id] }));
		await ada.call("calendar.create_event", meeting("Ada", { attendee_ids: [grace.id] }));
		await grace.call("calendar.create_event", meeting("Grace", { calendar_id: ada.id, attendee_ids: [hank.id] }));
	});

	it("counts the attendees by mail of a new event and of a change", async () => {
		await ada.call("calendar.set_grant", { principal_id: bot.id, access: "schedule" });
		await ada.call("directory.update_agent_policy", {
			principal_id: bot.id,
			mode: "allowlist",
			allowlist: ["partner.example"],
		});
		const guests = (...names: string[]) => names.map((name) => `${name}@partner.example`);
		// One attendee is free in this hour. Two addresses are too many, and one address uses the last one.
		await spend(ada.id, bot.id, CALENDAR_LIMITS.delegateInvitesPerHourDefault - 1, 60_000);
		const twoGuests = meeting("Two guests", { calendar_id: ada.id, attendee_emails: guests("one", "two") });
		expect(await codeOf(bot.call("calendar.create_event", twoGuests))).toBe("rate_limited");
		const { event } = await bot.call(
			"calendar.create_event",
			meeting("Guest", { calendar_id: ada.id, attendee_emails: guests("one") }),
		);
		expect(event.external_attendees.map((guest) => guest.email)).toEqual(guests("one"));
		// The create counted its address, so a change cannot add an address. The current address does not count again.
		const update = { event_id: event.id, calendar_id: ada.id };
		expect(await codeOf(bot.call("calendar.update_event", { ...update, attendee_emails: guests("one", "two") }))).toBe(
			"rate_limited",
		);
		await bot.call("calendar.update_event", { ...update, title: "Guest v2", attendee_emails: guests("one") });
	});

	it("follows the limit that an admin sets, for the hour and for the day", async () => {
		await ada.call("calendar.set_grant", { principal_id: bot.id, access: "schedule" });
		await owner.call("calendar.update_org_settings", { delegate_invites: { per_hour: 3, per_day: 5 } });
		await bot.call("calendar.create_event", meeting("Two", { calendar_id: ada.id, attendee_ids: [grace.id, hank.id] }));
		await bot.call("calendar.create_event", meeting("One", { calendar_id: ada.id, attendee_ids: [grace.id] }));
		const more = { ...meeting("More"), calendar_id: ada.id, attendee_ids: [hank.id] };
		const refused = await callTool(bot.key, "calendar_create_event", more);
		expect(refused.isError).toBe(true);
		expect(JSON.parse(refused.content[0]?.text ?? "{}")).toMatchObject({
			code: "rate_limited",
			message: expect.stringContaining("at most 3 attendees in one hour"),
		});
		// After one hour, the 3 attendees count only for the day. A new limit applies to them at the next call.
		await runInDurableObject(calendarStub(ada.id), (_instance, state) => {
			state.storage.sql.exec("UPDATE delegate_invites SET at = at - 3600001");
		});
		await owner.call("calendar.update_org_settings", { delegate_invites: { per_hour: 3, per_day: 4 } });
		await bot.call("calendar.create_event", more);
		const day = await bot.call("calendar.create_event", more).then(
			() => null,
			(error: ApiError) => error,
		);
		expect(day?.code).toBe("rate_limited");
		expect(day?.message).toContain("at most 4 attendees in one day");
	});

	it("follows the limit of the admin in a change of an event, and tells when no wait helps", async () => {
		await ada.call("calendar.set_grant", { principal_id: bot.id, access: "schedule" });
		await ada.call("directory.update_agent_policy", {
			principal_id: bot.id,
			mode: "allowlist",
			allowlist: ["partner.example"],
		});
		await owner.call("calendar.update_org_settings", { delegate_invites: { per_hour: 1, per_day: 5 } });
		const { event } = await bot.call("calendar.create_event", meeting("Plan", { calendar_id: ada.id }));
		const update = { event_id: event.id, calendar_id: ada.id };
		await bot.call("calendar.update_event", { ...update, attendee_ids: [grace.id] });
		// The hour is full. A change that adds a person, or only an address by mail, must wait.
		const refusal = (call: Promise<unknown>) =>
			call.then(
				() => null,
				(error: ApiError) => error,
			);
		const person = await refusal(bot.call("calendar.update_event", { ...update, attendee_ids: [grace.id, hank.id] }));
		expect(person?.code).toBe("rate_limited");
		expect(person?.message).toContain("at most 1 attendees in one hour");
		expect(person?.message).toContain("Try again in");
		const guest = { ...update, attendee_emails: ["one@partner.example"] };
		expect(await codeOf(bot.call("calendar.update_event", guest))).toBe("rate_limited");
		// One call with more attendees than the limit never passes, so the refusal does not tell the agent to wait.
		const large = meeting("Large", { calendar_id: ada.id, attendee_ids: [grace.id, hank.id] });
		const never = await refusal(bot.call("calendar.create_event", large));
		expect(never?.code).toBe("rate_limited");
		expect(never?.message).toContain("this call adds 2");
		expect(never?.message).not.toContain("Try again in");
	});

	it("limits a service account too, and frees the attendees of an hour and of a day when they get older", async () => {
		const { principal } = await owner.call("directory.create_service_account", {
			display_name: "Scheduler",
			address: "scheduler@dock.test",
		});
		const { api_key } = await owner.call("account.create_api_key", { principal_id: principal.id, label: "token" });
		const service = api(api_key.secret);
		await ada.call("calendar.set_grant", { principal_id: principal.id, access: "schedule" });
		const invite = meeting("Sync", { calendar_id: ada.id, attendee_ids: [grace.id] });

		await spend(ada.id, principal.id, CALENDAR_LIMITS.delegateInvitesPerHourDefault, 30 * 60_000);
		expect(await codeOf(service("calendar.create_event", invite))).toBe("rate_limited");
		// The attendees of more than one hour ago count only for the day.
		await runInDurableObject(calendarStub(ada.id), (_instance, state) => {
			state.storage.sql.exec("UPDATE delegate_invites SET at = at - 3600000");
		});
		await service("calendar.create_event", invite);

		await spend(ada.id, principal.id, CALENDAR_LIMITS.delegateInvitesPerDayDefault, 2 * 3_600_000);
		const refused = await service("calendar.create_event", invite).then(
			() => null,
			(error: ApiError) => error,
		);
		expect(refused?.status).toBe(429);
		expect(refused?.message).toContain(`at most ${CALENDAR_LIMITS.delegateInvitesPerDayDefault} attendees in one day`);
		// The attendees of more than one day ago do not count.
		await runInDurableObject(calendarStub(ada.id), (_instance, state) => {
			state.storage.sql.exec("UPDATE delegate_invites SET at = at - 86400000");
		});
		await service("calendar.create_event", invite);
	});
});

describe("the removal of a copy by the attendee", () => {
	it("removes the copy, tells the organizer that the attendee declined, and keeps it away after later changes", async () => {
		const { event } = await ada.call("calendar.create_event", meeting("Standup", { attendee_ids: [grace.id] }));
		await settleCalendars(ada.id, grace.id);
		const graceAt = await head(grace);
		const adaAt = await head(ada);
		expect(await codeOf(grace.call("calendar.delete_event", { event_id: event.id, base_revision: 7 }))).toBe(
			"conflict",
		);
		expect(await grace.call("calendar.delete_event", { event_id: event.id, dry_run: true })).toMatchObject({
			dry_run: true,
			event: { id: event.id, role: "attendee" },
		});
		expect((await grace.call("calendar.list_events", DAY)).events).toHaveLength(1);

		const removed = await grace.call("calendar.delete_event", { event_id: event.id, base_revision: 1 });
		expect(removed).toMatchObject({ dry_run: false, event: { id: event.id, role: "attendee" } });
		expect((await grace.call("calendar.list_events", DAY)).events).toEqual([]);
		await settleCalendars(ada.id, grace.id);
		expect((await ada.call("calendar.get_event", { event_id: event.id })).event.attendees).toEqual([
			{ principal_id: grace.id, display_name: "Grace Hopper", response: "declined" },
		]);
		expect(await changesAfter(ada, adaAt)).toEqual([{ type: "calendar.rsvp.changed", actor_id: grace.id }]);

		// A new title and a new time of the organizer do not add the copy again.
		await ada.call("calendar.update_event", {
			event_id: event.id,
			title: "Standup v2",
			when: { kind: "timed", start: "2030-03-04T12:00:00Z", end: "2030-03-04T13:00:00Z", time_zone: "UTC" },
		});
		await settleCalendars(ada.id, grace.id);
		expect((await grace.call("calendar.list_events", DAY)).events).toEqual([]);
		// The new time set the response of Grace to `needs_action`. Her calendar sends the decline again.
		expect((await ada.call("calendar.get_event", { event_id: event.id })).event.attendees).toEqual([
			{ principal_id: grace.id, display_name: "Grace Hopper", response: "declined" },
		]);
		// The organizer deletes the event: the copy is gone already, so the attendee gets no second record.
		await ada.call("calendar.delete_event", { event_id: event.id });
		await settleCalendars(ada.id, grace.id);
		expect(await changesAfter(grace, graceAt)).toEqual([{ type: "calendar.invitation.cancelled", actor_id: grace.id }]);
		const tombstones = await runInDurableObject(calendarStub(grace.id), (_instance, state) =>
			state.storage.sql.exec("SELECT event_id, state FROM copy_tombstones").toArray(),
		);
		expect(tombstones).toEqual([{ event_id: event.id, state: "cancelled" }]);
	});

	it("adds the copy again for a new invitation, also when the removal and the new invitation arrive as one state", async () => {
		const { event } = await ada.call("calendar.create_event", meeting("Planning", { attendee_ids: [grace.id] }));
		await settleCalendars(ada.id, grace.id);
		await grace.call("calendar.delete_event", { event_id: event.id });
		await settleCalendars(ada.id, grace.id);

		// Ada removes Grace, then invites her again.
		await ada.call("calendar.update_event", { event_id: event.id, attendee_ids: [] });
		await settleCalendars(ada.id, grace.id);
		const graceAt = await head(grace);
		await ada.call("calendar.update_event", { event_id: event.id, attendee_ids: [grace.id] });
		await settleCalendars(ada.id, grace.id);
		expect((await grace.call("calendar.list_events", DAY)).events).toEqual([
			expect.objectContaining({ id: event.id, my_response: "needs_action" }),
		]);
		expect(await changesAfter(grace, graceAt)).toEqual([{ type: "calendar.invitation.received", actor_id: ada.id }]);

		// The same with no delivery between the removal and the new invitation: the outbox sends one state.
		await grace.call("calendar.delete_event", { event_id: event.id });
		await settleCalendars(ada.id, grace.id);
		await ada.call("calendar.update_event", { event_id: event.id, attendee_ids: [] });
		await ada.call("calendar.update_event", { event_id: event.id, attendee_ids: [grace.id] });
		await settleCalendars(ada.id, grace.id);
		expect((await grace.call("calendar.list_events", DAY)).events.map((entry) => entry.id)).toEqual([event.id]);
	});

	it("does not add the copy again for a new invitation of an agent delegate, and adds it for one of a person", async () => {
		await ada.call("calendar.set_grant", { principal_id: bot.id, access: "schedule" });
		const { event } = await bot.call(
			"calendar.create_event",
			meeting("Pitch", { calendar_id: ada.id, attendee_ids: [grace.id] }),
		);
		await settleCalendars(ada.id, grace.id);
		await grace.call("calendar.delete_event", { event_id: event.id });
		await settleCalendars(ada.id, grace.id);

		// The agent removes Grace and invites her again. Her calendar drops the invitation and declines it again. The
		// result is the same when the removal arrives first and when the two changes arrive as one state.
		const update = { event_id: event.id, calendar_id: ada.id };
		for (const between of [true, false]) {
			await bot.call("calendar.update_event", { ...update, attendee_ids: [] });
			if (between) await settleCalendars(ada.id, grace.id);
			await bot.call("calendar.update_event", { ...update, attendee_ids: [grace.id] });
			await settleCalendars(ada.id, grace.id);
			expect((await grace.call("calendar.list_events", DAY)).events).toEqual([]);
			expect((await ada.call("calendar.get_event", { event_id: event.id })).event.attendees).toEqual([
				{ principal_id: grace.id, display_name: "Grace Hopper", response: "declined" },
			]);
		}

		// Ada does the same herself: the copy comes back.
		await ada.call("calendar.update_event", { event_id: event.id, attendee_ids: [] });
		await ada.call("calendar.update_event", { event_id: event.id, attendee_ids: [grace.id] });
		await settleCalendars(ada.id, grace.id);
		expect((await grace.call("calendar.list_events", DAY)).events).toEqual([
			expect.objectContaining({ id: event.id, my_response: "needs_action", sent_by: null }),
		]);
	});

	it("removes each occurrence of a series from the busy times and the reminders", async () => {
		const { event } = await ada.call(
			"calendar.create_event",
			meeting("Daily", { attendee_ids: [grace.id], recurrence: { frequency: "daily", interval: 1, count: 5 } }),
		);
		await settleCalendars(ada.id, grace.id);
		await grace.call("calendar.delete_event", { event_id: event.id });
		const busy = await grace.call("calendar.query_free_busy", {
			principal_ids: grace.id,
			time_min: "2030-03-04T00:00:00Z",
			time_max: "2030-03-10T00:00:00Z",
		});
		expect(busy.calendars[0]?.busy).toEqual([]);
		const reminders = await runInDurableObject(calendarStub(grace.id), (_instance, state) =>
			state.storage.sql.exec("SELECT event_id FROM reminders").toArray(),
		);
		expect(reminders).toEqual([]);
	});

	it("lets only the attendee remove a copy, with calendar.write", async () => {
		const { event } = await ada.call("calendar.create_event", meeting("Retro", { attendee_ids: [grace.id] }));
		await settleCalendars(ada.id, grace.id);
		const readOnly = await narrowKey(grace, ["calendar.read"]);
		expect(await codeOf(readOnly("calendar.delete_event", { event_id: event.id }))).toBe("forbidden");
		// A delegate of the attendee changes only the events that it added.
		await grace.call("calendar.set_grant", { principal_id: bot.id, access: "schedule" });
		expect(await codeOf(bot.call("calendar.delete_event", { event_id: event.id, calendar_id: grace.id }))).toBe(
			"forbidden",
		);
		expect((await grace.call("calendar.list_events", DAY)).events).toHaveLength(1);

		const writeKey = (
			await grace.call("account.create_api_key", {
				label: "write",
				scopes: ["calendar.read", "calendar.write"],
			})
		).api_key.secret;
		const tool = await callTool(writeKey, "calendar_delete_event", { event_id: event.id });
		expect(tool.isError).toBeUndefined();
		expect((await grace.call("calendar.list_events", DAY)).events).toEqual([]);
	});

	it("drops an older state after the organizer deleted the event, and a state of an old Worker after a removal", async () => {
		const { event } = await ada.call("calendar.create_event", meeting("Offsite", { attendee_ids: [grace.id] }));
		await settleCalendars(ada.id, grace.id);
		const state = (sequence: number, extra: Record<string, unknown> = {}) => ({
			v: 1 as const,
			event_id: event.id,
			sequence,
			deleted: false,
			revision: 1,
			organizer: { principal_id: ada.id, display_name: "Ada Lovelace", kind: "human" as const },
			fields: {
				title: "Offsite",
				description: "",
				location: "",
				visibility: "default" as const,
				all_day: false,
				start_at: Date.parse("2030-03-04T10:00:00Z"),
				end_at: Date.parse("2030-03-04T11:00:00Z"),
				start_date: null,
				end_date: null,
				time_zone: "UTC",
			},
			attendees: [
				{ principal_id: grace.id, display_name: "Grace Hopper", response: "needs_action" as const, responded_at: 1 },
			],
			...extra,
		});
		const copies = async () => (await grace.call("calendar.list_events", DAY)).events.map((entry) => entry.id);

		// The organizer deletes the event. A late state of the invitation does not add the copy again.
		await ada.call("calendar.delete_event", { event_id: event.id });
		await settleCalendars(ada.id, grace.id);
		await calendarStub(grace.id).applySnapshot(grace.id, state(1, { invited_sequence: 1 }));
		expect(await copies()).toEqual([]);
		// A state of an old Worker with a newer sequence adds the copy again after a cancellation.
		await calendarStub(grace.id).applySnapshot(grace.id, state(50));
		expect(await copies()).toEqual([event.id]);

		// After a removal, a state without `invited_sequence` (a Worker before schema 8) does not add the copy, also
		// with a newer sequence. A new invitation does.
		const { event: second } = await ada.call(
			"calendar.create_event",
			meeting("Offsite 2", { attendee_ids: [grace.id] }),
		);
		await settleCalendars(ada.id, grace.id);
		await grace.call("calendar.delete_event", { event_id: second.id });
		await calendarStub(grace.id).applySnapshot(grace.id, { ...state(99), event_id: second.id });
		expect(await copies()).toEqual([event.id]);
		// A late delete, with the sequence of the removed copy, does not change the tombstone to `cancelled`.
		await calendarStub(grace.id).applySnapshot(grace.id, { v: 1, event_id: second.id, sequence: 1, deleted: true });
		const tombstones = await runInDurableObject(calendarStub(grace.id), (_instance, storage) =>
			storage.storage.sql.exec("SELECT event_id, state FROM copy_tombstones").toArray(),
		);
		expect(tombstones).toEqual([{ event_id: second.id, state: "removed" }]);
		const mark = { principal_id: bot.id, display_name: "Billing Bot", kind: "agent" as const };
		await calendarStub(grace.id).applySnapshot(grace.id, {
			...state(100, { invited_sequence: 100, sent_by: null }),
			event_id: second.id,
		});
		expect(await copies()).toEqual([event.id, second.id]);

		// A state of an old Worker has no `sent_by`: the copy keeps the mark that it has.
		await calendarStub(grace.id).applySnapshot(grace.id, {
			...state(101, { invited_sequence: 100, sent_by: mark }),
			event_id: second.id,
		});
		await calendarStub(grace.id).applySnapshot(grace.id, { ...state(102, { revision: 9 }), event_id: second.id });
		expect((await grace.call("calendar.get_event", { event_id: second.id })).event).toMatchObject({
			revision: 9,
			sent_by: mark,
		});
	});
});

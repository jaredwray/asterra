import { ApiError, type Mailbox } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import { mailboxNav } from "../src/features/mail/mailboxNav.ts";
import {
	approvalFrom,
	type CardCount,
	cardLabel,
	hasOverview,
	isGone,
	keepOrder,
	kindBadge,
	mailHomePath,
	moreUnread,
	needsThreads,
	overviewMailboxes,
	rankCards,
	rightsBadge,
	shownItems,
	summaryLine,
} from "../src/features/mail/overview.ts";
import { markPersonMailboxes } from "../src/routes.ts";

const ALL = ["mail.read", "mail.modify", "mail.send"];
function mailbox(id: string, kind: Mailbox["kind"], name: string, scopes = ALL, service = false): Mailbox {
	return { id, kind, address: `${name.toLowerCase()}@x.test`, display_name: name, service, scopes, aliases: [] };
}
const own = mailbox("prn_01JD000000000000000000OWN0", "personal", "Me");
const support = mailbox("tmb_01JD0000000000000000SUPP0", "team", "Support");
const office = mailbox("tmb_01JD0000000000000000OFFI0", "team", "Office");
const sendOnly = mailbox("tmb_01JD0000000000000000SEND0", "team", "Outbound", ["mail.send"]);
const ada = mailbox("prn_01JD000000000000000000ADA0", "delegated", "Ada", ["mail.read"]);
const bot = mailbox("prn_01JD000000000000000000BOT0", "agent", "Bot", ["mail.read"]);
const ci = mailbox("prn_01JD0000000000000000000CI0", "agent", "CI", ["mail.read"], true);
markPersonMailboxes([ada.id], [bot.id, ci.id]);

const ready = (unread: number, screener = 0, version = 1): CardCount => ({
	status: "ready",
	unread,
	screener,
	version,
});

describe("hasOverview and mailHomePath", () => {
	// The overview shows for the same people as the mailbox rows of the sidebar, so the two rules cannot drift.
	it.each([
		["the list that loads", null, false],
		["the own mailbox alone", [own], false],
		["a team mailbox that the person can only send from", [own, sendOnly], false],
		["a readable team mailbox", [own, support], true],
		["a readable delegated mailbox", [own, ada], true],
		["an agent mailbox", [own, bot], true],
	] as const)("%s", (_name, list, expected) => {
		expect(hasOverview(list)).toBe(expected);
		expect(mailboxNav(list, null, null) !== null).toBe(expected);
		expect(mailHomePath(list)).toBe(expected ? "/mail" : "/mail/inbox");
	});
});

describe("overviewMailboxes", () => {
	it("gives cards in the order of the sidebar, keeps agents apart, and leaves out a mailbox without mail.read", () => {
		const { cards, agents } = overviewMailboxes([bot, ada, support, own, sendOnly, office, ci]);
		expect(cards.map((m) => m.display_name)).toEqual(["Me", "Support", "Office", "Ada"]);
		expect(agents.map((m) => m.display_name)).toEqual(["Bot", "CI"]);
	});
});

describe("rankCards", () => {
	it("puts unread first, then the Screener, then up to date and loading, then failed, each in sidebar order", () => {
		const cards = [own, support, office, ada];
		const counts = new Map<string, CardCount>([
			[own.id, ready(0)],
			[support.id, { status: "error", gone: false }],
			[office.id, ready(0, 2)],
			[ada.id, ready(50)],
		]);
		expect(rankCards(cards, counts)).toEqual([ada.id, office.id, own.id, support.id]);
		// A count does not tell urgency: with unread mail in each, the own mailbox stays first.
		const both = new Map<string, CardCount>([
			[own.id, ready(1)],
			[support.id, ready(50)],
		]);
		expect(rankCards([own, support], both)).toEqual([own.id, support.id]);
		// A card that still loads is with the cards that are up to date.
		expect(rankCards([own, support], new Map([[support.id, ready(0)]]))).toEqual([own.id, support.id]);
	});
});

describe("keepOrder", () => {
	it("keeps the order that shows, adds a new mailbox at the end, and removes a mailbox that left", () => {
		// Support got unread mail after the first order: it does not move up below the pointer.
		expect(keepOrder(["a", "support", "c"], ["support", "a", "c"])).toEqual(["a", "support", "c"]);
		expect(keepOrder(["a", "b"], ["new", "b", "a"])).toEqual(["a", "b", "new"]);
		expect(keepOrder(["a", "gone", "b"], ["b", "a"])).toEqual(["a", "b"]);
	});
});

describe("shownItems", () => {
	it("shows the first items and counts the rest until the person shows them all", () => {
		const items = [1, 2, 3, 4, 5, 6, 7, 8];
		expect(shownItems(items, false, 6)).toEqual({ shown: [1, 2, 3, 4, 5, 6], more: 2 });
		expect(shownItems(items, true, 6)).toEqual({ shown: items, more: 0 });
		expect(shownItems(items.slice(0, 6), false, 6).more).toBe(0);
	});
});

describe("summaryLine", () => {
	const none = { loading: false, unread: 0, unreadMailboxes: 0, approvals: 0, screener: 0, failed: 0 };
	it.each([
		["loading", { ...none, loading: true, unread: 3 }, " "],
		["nothing waits", none, "You are up to date."],
		["one part, singular", { ...none, unread: 1, unreadMailboxes: 1 }, "You have 1 unread conversation in 1 mailbox."],
		["approvals alone", { ...none, approvals: 1 }, "You have 1 message to approve."],
		[
			"two parts",
			{ ...none, approvals: 2, screener: 1 },
			"You have 2 messages to approve and 1 sender in the Screener.",
		],
		[
			"three parts",
			{ ...none, unread: 17, unreadMailboxes: 3, approvals: 2, screener: 2 },
			"You have 17 unread conversations in 3 mailboxes, 2 messages to approve and 2 senders in the Screener.",
		],
		[
			"a failed card with parts",
			{ ...none, approvals: 1, failed: 1 },
			"You have 1 message to approve. 1 mailbox did not load.",
		],
		["failed cards and nothing else", { ...none, failed: 2 }, "2 mailboxes did not load."],
	] as const)("%s", (_name, input, expected) => {
		expect(summaryLine(input)).toBe(expected);
	});
});

describe("needsThreads", () => {
	it("reads the rows of a card only when it has unread mail and its mailbox changed", () => {
		expect(needsThreads(ready(3, 0, 7), null)).toBe(true);
		expect(needsThreads(ready(3, 0, 8), 7)).toBe(true);
		expect(needsThreads(ready(3, 0, 7), 7)).toBe(false);
		expect(needsThreads(ready(0, 0, 8), 7)).toBe(false);
		expect(needsThreads({ status: "loading" }, null)).toBe(false);
		expect(needsThreads({ status: "error", gone: false }, null)).toBe(false);
	});
});

it("moreUnread never goes below 0 when the list has more rows than the count", () => {
	expect(moreUnread(12, 3)).toBe(9);
	expect(moreUnread(2, 3)).toBe(0);
});

describe("the badges and the name of a card", () => {
	it("names the kind and the rights", () => {
		expect([own, support, ada, bot, ci].map(kindBadge)).toEqual([
			null,
			"Shared",
			"Delegated",
			"Agent",
			"Service account",
		]);
		expect(rightsBadge(ALL)).toBeNull();
		expect(rightsBadge(["mail.read", "mail.modify"])).toBeNull();
		expect(rightsBadge(["mail.read", "mail.send"])).toBe("Read and send");
		expect(rightsBadge(["mail.read"])).toBe("Read only");
	});

	it("gives the link of a card one name with the kind, the rights, the address and the count", () => {
		expect(cardLabel(support, ready(12))).toBe("Support, shared mailbox, support@x.test, 12 unread conversations");
		expect(cardLabel(own, ready(0))).toBe("My mailbox, me@x.test, no unread mail");
		expect(cardLabel(ada, { status: "loading" })).toBe("Ada, the mailbox of a person, read only, ada@x.test");
	});
});

describe("approvalFrom", () => {
	const agent = { principal_id: bot.id, kind: "agent" as const, display_name: "Bot" };
	it("names the mailbox that a draft goes out from", () => {
		expect(approvalFrom({ mailbox_id: bot.id, agent }, [own, support], own.id)).toBeNull();
		expect(approvalFrom({ mailbox_id: own.id, agent }, [own, support], own.id)).toBe("My mailbox");
		expect(approvalFrom({ mailbox_id: support.id, agent }, [own, support], own.id)).toBe("Support");
		expect(approvalFrom({ mailbox_id: "tmb_01JD0000000000000000GONE0", agent }, [own], own.id)).toBe("a team mailbox");
		expect(approvalFrom({ mailbox_id: ada.id, agent }, null, own.id)).toBe("the mailbox of a person");
	});
});

it("isGone is true only when the person cannot use the mailbox now", () => {
	expect(isGone(new ApiError(403, { code: "forbidden" }))).toBe(true);
	expect(isGone(new ApiError(404, { code: "not_found" }))).toBe(true);
	expect(isGone(new ApiError(500, { code: "internal" }))).toBe(false);
	expect(isGone(new Error("offline"))).toBe(false);
});

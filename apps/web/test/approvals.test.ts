import { ApiError, type DraftLogEntry } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import {
	alwaysChoices,
	approvalLine,
	approvedText,
	decidedText,
	draftIsGone,
	editsOf,
	expiresText,
	formOf,
	holdText,
	htmlPartNotice,
	logText,
	parseAddresses,
	pendingSendText,
	recipientsLine,
	showApprovals,
} from "../src/features/mail/approvals.ts";

// The approvals view of Mail: a person approves, changes or rejects mail that waits. The approval rule of a
// mailbox held it, or the outbound policy of an agent. The server decides who can approve. These are the words
// and the edits that the view sends.

const DRAFT = { to: ["customer@example.org"], cc: [], bcc: ["audit@example.org"], subject: "Invoice 42" };
const AGENT = { principal_id: "prn_bot", kind: "agent" as const, display_name: "Commander" };
const PERSON = { principal_id: "prn_jared", display_name: "Jared Wray" };

describe("the approvals of Mail", () => {
	it("shows the Approvals item while mail waits, and while the view is open", () => {
		expect(showApprovals(2, false)).toBe(true);
		expect(showApprovals(0, true)).toBe(true);
		expect(showApprovals(0, false)).toBe(false);
		// A person whose own mail waits must find it, also when no mail waits for the decision of that person.
		expect(showApprovals(0, false, 1)).toBe(true);
	});

	it("tells why a draft waits: the rule of the mailbox, the policy of the agent, or the two", () => {
		const draft = { agent: AGENT, blocked_recipients: [], unapproved_recipients: [] };
		expect(holdText({ ...draft, held_by: "policy", blocked_recipients: ["customer@example.org"] })).toBe(
			"The outbound policy of Commander does not allow mail to customer@example.org.",
		);
		expect(holdText({ ...draft, held_by: "mailbox", unapproved_recipients: ["ada@example.com"] })).toBe(
			"Mail of Commander from this mailbox to ada@example.com needs an approval.",
		);
		// The person who decides for the mailbox also decides for the policy, so the view tells the two reasons.
		expect(
			holdText({
				...draft,
				held_by: "mailbox",
				unapproved_recipients: ["ada@example.com", "customer@example.org"],
				blocked_recipients: ["customer@example.org"],
			}),
		).toBe(
			"Mail of Commander from this mailbox to ada@example.com, customer@example.org needs an approval. The outbound policy of Commander does not allow mail to customer@example.org.",
		);
	});

	// Approve always sends `always_recipients` only when the person removed a recipient. The server compares
	// the addresses in lowercase, and a recipient in two fields is one recipient.
	// A recipient that the sender can mail already is not a choice: the server adds nothing for it.
	it("names each recipient that waits one time, in lowercase, for the choice of Approve always", () => {
		expect(
			alwaysChoices({
				to: ["Customer@Example.org", "known@example.com"],
				cc: ["ada@example.com"],
				bcc: ["customer@example.org", "blocked@example.net"],
				unapproved_recipients: ["customer@example.org", "ada@example.com"],
				blocked_recipients: ["blocked@example.net"],
			}),
		).toEqual(["customer@example.org", "ada@example.com", "blocked@example.net"]);
	});

	it("tells a person whose mail waits who can approve it", () => {
		const people = ["Ada", "Cy", "Grace", "Olive", "Ann"].map((display_name) => ({ display_name }));
		expect(pendingSendText(people.slice(0, 1))).toBe("Your mail waits for the approval of Ada. Nothing was sent yet.");
		expect(pendingSendText(people.slice(0, 3))).toBe(
			"Your mail waits for the approval of Ada, Cy or Grace. Nothing was sent yet.",
		);
		expect(pendingSendText(people)).toBe(
			"Your mail waits for the approval of Ada, Cy, Grace and 2 more people. Nothing was sent yet.",
		);
	});

	it("names the agent and the person on the sent copy of approved mail only", () => {
		const sent = { sent_by: AGENT, approved_by: PERSON, edited: false };
		expect(approvalLine(sent)).toBe("Written by Commander, approved by Jared Wray");
		expect(approvalLine({ ...sent, edited: true })).toBe("Written by Commander, changed and approved by Jared Wray");
		// Mail that an agent sent with no approval, and mail of a person, have no line.
		expect(approvalLine({ sent_by: AGENT, approved_by: null, edited: false })).toBeNull();
		expect(approvalLine({ sent_by: null, approved_by: null, edited: false })).toBeNull();
	});

	// The form sends only the fields that the person changed, so an approval with no change is not an edit.
	it("sends only the changed fields of the edit form, in the form of the server", () => {
		const form = formOf(DRAFT, "Pay us.");
		expect(form).toEqual({
			to: "customer@example.org",
			cc: "",
			bcc: "audit@example.org",
			subject: "Invoice 42",
			text: "Pay us.",
		});
		expect(editsOf(DRAFT, "Pay us.", form)).toEqual({ edits: null, error: null });
		// The space and the order of one unchanged list are not a change.
		expect(editsOf(DRAFT, "Pay us.", { ...form, to: " customer@example.org ; " })).toEqual({
			edits: null,
			error: null,
		});
		expect(
			editsOf(DRAFT, "Pay us.", {
				...form,
				to: "billing@partner.example,\ncustomer@example.org",
				bcc: "",
				text: "Pay.",
			}),
		).toEqual({
			edits: { to: ["billing@partner.example", "customer@example.org"], bcc: [], text: "Pay." },
			error: null,
		});
		expect(editsOf(DRAFT, "Pay us.", { ...form, subject: "" }).edits).toEqual({ subject: "" });
	});

	it("refuses an edit form with a wrong address or with no recipient", () => {
		const form = formOf(DRAFT, "Pay us.");
		expect(editsOf(DRAFT, "Pay us.", { ...form, cc: "not an address, ok@example.org" })).toEqual({
			edits: null,
			error: "not an address is not an email address.",
		});
		expect(editsOf(DRAFT, "Pay us.", { ...form, to: "", bcc: "" })).toEqual({
			edits: null,
			error: "Enter at least one recipient.",
		});
		expect(parseAddresses("a@example.org; b@example.org,\n ,bad")).toEqual({
			addresses: ["a@example.org", "b@example.org"],
			invalid: ["bad"],
		});
	});

	it("tells the recipients, the expiry and the result of a decision in words", () => {
		expect(recipientsLine(DRAFT)).toBe("To customer@example.org. Bcc audit@example.org.");
		const now = Date.parse("2026-12-03T12:00:00Z");
		expect(expiresText("2026-12-10T12:00:00Z", now)).toBe("Expires in 7 days");
		expect(expiresText("2026-12-04T13:00:00Z", now)).toBe("Expires in 1 day");
		expect(expiresText("2026-12-03T18:00:00Z", now)).toBe("Expires today");
		expect(approvedText({ agent: AGENT }, [])).toBe("The mail of Commander is sent.");
		expect(approvedText({ agent: AGENT }, ["customer@example.org"])).toBe(
			"The mail of Commander is sent. Commander can now send mail to customer@example.org without an approval.",
		);
		// Approve always can add one address to the two lists. The toast names it one time.
		expect(approvedText({ agent: AGENT }, ["customer@example.org"], ["ada@example.com", "customer@example.org"])).toBe(
			"The mail of Commander is sent. Commander can now send mail to ada@example.com, customer@example.org without an approval.",
		);
		const decided = { decided_by: PERSON, reason: null, edited: false };
		expect(decidedText({ ...decided, status: "approved", edited: true })).toBe(
			"Approved by Jared Wray, with changes. The mail is sent.",
		);
		expect(decidedText({ ...decided, status: "rejected", reason: "Wrong customer." })).toBe(
			"Rejected by Jared Wray: Wrong customer. Nothing was sent.",
		);
		// The expiry is a rejection with no person and the reason `expired`.
		expect(decidedText({ status: "rejected", decided_by: null, reason: "expired", edited: false })).toBe(
			"This mail expired. Nothing was sent.",
		);
		expect(decidedText({ status: "canceled", decided_by: null, reason: null, edited: false })).toBe(
			"The sender canceled this mail. Nothing was sent.",
		);
	});

	it("tells what the review does not show of the HTML part: the recipient gets the HTML of the agent", () => {
		const plain = { html: null, remote_images_blocked: 0, html_unreadable: false };
		expect(htmlPartNotice(plain)).toBeNull();
		expect(htmlPartNotice({ ...plain, html: "<p>Hello</p>" })).toMatchObject({ warning: false });
		// A remote image tells its server about the recipient, and the view hides it. So the person gets a warning.
		expect(htmlPartNotice({ ...plain, html: "<p>Hello</p>", remote_images_blocked: 2 })).toEqual({
			warning: true,
			text: expect.stringContaining("It has 2 remote images."),
		});
		// HTML that the sanitizer cannot read still goes out.
		expect(htmlPartNotice({ ...plain, html_unreadable: true })).toEqual({
			warning: true,
			text: expect.stringContaining("Asterra cannot show the HTML part"),
		});
	});

	it("tells each entry of the draft log with its actor", () => {
		const entry = (action: DraftLogEntry["action"], reason: string | null = null) => ({
			action,
			reason,
			actor: { principal_id: "prn_jared", kind: "human" as const, display_name: "Jared Wray" },
		});
		expect(logText(entry("approved"))).toBe("Jared Wray approved the mail");
		expect(logText(entry("rejected", "Wrong customer."))).toBe("Jared Wray rejected the mail: Wrong customer.");
		expect(
			logText({
				...entry("expired", "expired"),
				actor: { principal_id: null, kind: "system", display_name: "Asterra" },
			}),
		).toBe("Asterra ended the mail: it expired");
	});

	// A row goes away only when the draft has a decision. Each other error keeps the row for a second try.
	it("removes a draft after an answer that tells a decision, and keeps it after each other error", () => {
		const error = (code: string) => new ApiError(409, { code, message: "x" });
		expect(draftIsGone(error("conflict"))).toBe(true);
		expect(draftIsGone(error("not_found"))).toBe(true);
		expect(draftIsGone(error("forbidden"))).toBe(false);
		expect(draftIsGone(new TypeError("offline"))).toBe(false);
	});
});

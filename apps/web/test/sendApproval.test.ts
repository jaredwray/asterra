import { MAIL_APPROVAL_LIMITS, type Principal } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import {
	addApprovedRecipient,
	approversText,
	copyCandidates,
	copyListFull,
	ownRuleText,
	senderRows,
} from "../src/features/mail/sendApproval.ts";

// The Approvals section of the settings of a mailbox: who needs an approval to send, and the lists that the
// section changes. The server applies the rule. These are the rows and the inputs that the section makes.

function principal(id: string, change: Partial<Principal> = {}): Principal {
	return {
		id,
		kind: "human",
		display_name: id,
		address: `${id}@example.com`,
		org_role: "member",
		sponsor_id: null,
		outbound_policy: null,
		mail_approval: null,
		suggestion_accept: null,
		created_at: "2026-01-01T00:00:00.000Z",
		archived_at: null,
		description: null,
		created_by: null,
		...change,
	};
}

describe("the approval rule in the settings of a mailbox", () => {
	// A member who cannot send has no mail to approve. A row for that member would offer a rule with no effect.
	it("has one row for each principal that can send from the mailbox, with its rule", () => {
		const stored = [
			{
				principal_id: "ada",
				scopes: ["mail.read", "mail.send"],
				requires_approval: true,
				approved_recipients: ["a@x.org"],
			},
			{ principal_id: "cy", scopes: ["mail.read", "mail.modify"], requires_approval: false, approved_recipients: [] },
			// The directory did not give this principal. Its row stays, so a person can still change its rule.
			{ principal_id: "prn_gone", scopes: ["mail.send"], requires_approval: false, approved_recipients: [] },
		];
		expect(senderRows(stored, [principal("ada"), principal("cy")])).toEqual([
			expect.objectContaining({ id: "ada", name: "ada", requiresApproval: true, approvedRecipients: ["a@x.org"] }),
			expect.objectContaining({ id: "prn_gone", name: "Unknown account", requiresApproval: false }),
		]);
		// In a shared mailbox where everyone can send, each person who is a member sends too, but an agent does not.
		const bot = { principal_id: "bot", scopes: ["mail.read"], requires_approval: false, approved_recipients: [] };
		const known = [principal("ada"), principal("cy"), principal("bot", { kind: "agent" })];
		expect(senderRows([...stored, bot], known, ["mail.read", "mail.send"]).map((row) => row.id)).toEqual([
			"ada",
			"cy",
			"prn_gone",
		]);
	});

	it("adds one address to the approved recipients in lowercase, and refuses a wrong or a second one", () => {
		expect(addApprovedRecipient(["a@x.org"], " Billing@Partner.example ")).toEqual({
			list: ["a@x.org", "billing@partner.example"],
			error: null,
		});
		expect(addApprovedRecipient([], "not an address").list).toBeNull();
		expect(addApprovedRecipient(["a@x.org"], "A@X.org")).toEqual({
			list: null,
			error: "a@x.org is in the list already.",
		});
		const full = Array.from({ length: MAIL_APPROVAL_LIMITS.approvedRecipients }, (_, index) => `p${index}@x.org`);
		expect(addApprovedRecipient(full, "new@x.org").error).toContain(
			`at most ${MAIL_APPROVAL_LIMITS.approvedRecipients}`,
		);
	});

	// The server refuses an agent and an archived person in the copy list, so the list does not offer them.
	it("offers only active people who are not in the copy list of an agent", () => {
		const people = [
			principal("zoe"),
			principal("ada"),
			principal("bot", { kind: "agent" }),
			principal("old", { archived_at: "2026-02-01T00:00:00.000Z" }),
			principal("cy"),
		];
		expect(copyCandidates(people, ["cy"]).map((person) => person.id)).toEqual(["ada", "zoe"]);
		const ids = Array.from({ length: MAIL_APPROVAL_LIMITS.autoCc }, (_, index) => `p${index}`);
		expect(copyListFull(ids)).toBe(true);
		expect(copyListFull(ids.slice(1))).toBe(false);
	});

	it("tells a person the own rule in a mailbox of a different owner", () => {
		const owner = approversText({ kind: "delegated", owner: "Ada Lovelace" });
		expect(ownRuleText({ requires_approval: false, approved_recipients: [] }, owner)).toBe(
			"The mail that you send from this mailbox needs no approval.",
		);
		expect(ownRuleText({ requires_approval: true, approved_recipients: [] }, owner)).toBe(
			"The mail that you send from this mailbox waits for the approval of Ada Lovelace.",
		);
		expect(
			ownRuleText({ requires_approval: true, approved_recipients: ["a@x.org"] }, approversText({ kind: "team" })),
		).toBe(
			"The mail that you send from this mailbox waits for the approval of a member who sends without an approval, an owner or an admin. Mail goes out at once when each of its recipients is in your approved recipients: a@x.org.",
		);
	});
});

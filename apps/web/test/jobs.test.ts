import { ASSIGNMENT_LIMITS } from "@asterra/contracts";
import { describe, expect, it } from "vitest";
import { chunks, missingIds, threadTarget } from "../src/features/assignments/jobs.ts";
import { markPersonMailboxes } from "../src/routes.ts";

// The Jobs page opens the thread of each job, and the chips ask the server for at most 100 threads in one call. A
// wrong link opens a different mailbox, and a call with more ids gets `invalid`, so no chip shows.

describe("threadTarget", () => {
	it("opens the thread in the mailbox or the room of the job", () => {
		const thread = "thr_01JD0000000000000000000000";
		// The own mailbox of the person has no id in the path.
		expect(threadTarget({ kind: "mail_thread", owner_id: "prn_self", thread_id: thread }, "prn_self")).toBe(
			`/mail/all/${thread}`,
		);
		expect(threadTarget({ kind: "mail_thread", owner_id: "tmb_support", thread_id: thread }, "prn_self")).toBe(
			`/mail/team/tmb_support/all/${thread}`,
		);
		markPersonMailboxes(["prn_ada"]);
		expect(threadTarget({ kind: "mail_thread", owner_id: "prn_ada", thread_id: thread }, "prn_self")).toBe(
			`/mail/person/prn_ada/all/${thread}`,
		);
		expect(threadTarget({ kind: "chat_thread", owner_id: "rm_deals", thread_id: "cmsg_1" }, "prn_self")).toBe(
			"/chat/rm_deals",
		);
	});
});

describe("the calls of the chips", () => {
	it("asks once for each thread that the cache does not have, in calls of at most 100 ids", () => {
		const ids = Array.from({ length: ASSIGNMENT_LIMITS.markerThreads + 1 }, (_, i) => `thr_${i}`);
		const wanted = missingIds([...ids, "thr_0"], new Set(["thr_5"]));
		expect(wanted).toHaveLength(ASSIGNMENT_LIMITS.markerThreads);
		expect(wanted).not.toContain("thr_5");
		expect(chunks(wanted, ASSIGNMENT_LIMITS.markerThreads)).toEqual([wanted]);
		expect(chunks(ids, ASSIGNMENT_LIMITS.markerThreads).map((group) => group.length)).toEqual([100, 1]);
	});
});

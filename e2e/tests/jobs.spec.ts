import { type APIRequestContext, expect, test } from "@playwright/test";
import { createAgent, deleteAgents } from "../support/agents.ts";
import { signIn, unique } from "../support/chat.ts";
import { BASE_URL } from "../support/server.ts";

// A person who gives jobs to agents must see which threads have a job and what each job waits on. The Jobs page
// lists the jobs, and the thread lists of Mail and Chat show an "Assigned" chip to each reader.
const H = { origin: BASE_URL, "content-type": "application/json" };

async function json<T>(response: Awaited<ReturnType<APIRequestContext["get"]>>): Promise<T> {
	expect(response.ok(), `${response.url()}: ${response.status()} ${await response.text()}`).toBe(true);
	return (await response.json()) as T;
}

test("the Jobs page lists the jobs, and Mail and Chat mark the threads that have a job", async ({
	browser,
	request,
}) => {
	const tomasz = await signIn(browser, "tomasz", { viewport: { width: 1280, height: 860 } });
	const nadia = await signIn(browser, "nadia");
	const me = await json<{ principal: { id: string } }>(await tomasz.request.get("/api/v1/account", { headers: H }));
	const agent = await createAgent(tomasz, request, "Kickoff Planner", me.principal.id);
	try {
		await json(
			await tomasz.request.post("/api/v1/mail/delegates", {
				headers: H,
				data: { principal_id: agent.id, scopes: ["mail.read", "mail.send"], requires_approval: true },
			}),
		);
		const subjects = [unique("Kickoff for the Q1 rollout"), unique("Kickoff: Northwind onboarding")];
		for (const subject of subjects) {
			await json(
				await nadia.request.post("/api/v1/mail/messages", {
					headers: H,
					data: { to: ["tomasz@example.com"], subject, text: "Can we set up a kickoff call next week?" },
				}),
			);
		}
		const threadIds: string[] = [];
		for (const subject of subjects) {
			let id: string | undefined;
			for (let i = 0; i < 20 && !id; i++) {
				const { threads } = await json<{ threads: { id: string }[] }>(
					await tomasz.request.get(`/api/v1/mail/threads?query=${encodeURIComponent(`subject:"${subject}"`)}`, {
						headers: H,
					}),
				);
				id = threads[0]?.id;
				if (!id) await new Promise((resolve) => setTimeout(resolve, 250));
			}
			if (!id) throw new Error(`no thread for ${subject}`);
			threadIds.push(id);
		}
		const jobs: string[] = [];
		for (const [index, threadId] of threadIds.entries()) {
			const { assignment } = await json<{ assignment: { id: string } }>(
				await tomasz.request.post("/api/v1/assignments", {
					headers: H,
					data: {
						source: { kind: "mail_thread", mailbox_id: me.principal.id, thread_id: threadId },
						assignee_id: agent.id,
						instructions:
							index === 0 ? "Find 30 minutes next week. Include Nadia." : "Propose two times and draft an agenda.",
					},
				}),
			);
			jobs.push(assignment.id);
		}
		// The agent writes the reply of the first job. It waits for the approval of Tomasz.
		const held = await json<{ status: string; draft_id: string }>(
			await agent.post("/api/v1/mail/messages", {
				mailbox_id: me.principal.id,
				to: ["nadia@example.com"],
				subject: `Re: ${subjects[0]}`,
				text: "Does Tuesday at 10:00 work?",
			}),
		);
		expect(held.status).toBe("pending_approval");
		await json(
			await agent.post(`/api/v1/assignments/${jobs[0]}/report`, {
				draft: { draft_id: held.draft_id, mailbox_id: me.principal.id },
			}),
		);
		await json(
			await agent.post(`/api/v1/assignments/${jobs[1]}/report`, {
				note: "Asked Northwind for their time zone.",
				proposed_time: { start: "2030-01-08T15:00:00Z", end: "2030-01-08T15:30:00Z" },
			}),
		);

		// A chat thread with a job.
		const { room } = await json<{ room: { id: string } }>(
			await tomasz.request.post("/api/v1/chat/rooms", {
				headers: H,
				data: { kind: "public", name: unique("deals"), member_ids: [agent.id] },
			}),
		);
		const { message } = await json<{ message: { id: string } }>(
			await tomasz.request.post(`/api/v1/chat/rooms/${room.id}/messages`, {
				headers: H,
				data: { text: "Acme asks for a kickoff before the end of the month." },
			}),
		);
		await json(
			await tomasz.request.post(`/api/v1/chat/rooms/${room.id}/messages`, {
				headers: H,
				data: { text: "Unrelated: the demo build is up." },
			}),
		);
		await json(
			await tomasz.request.post("/api/v1/assignments", {
				headers: H,
				data: { source: { kind: "chat_thread", room_id: room.id, message_id: message.id }, assignee_id: agent.id },
			}),
		);

		const page = await tomasz.newPage();
		await page.goto("/mail/inbox");
		for (const subject of subjects) {
			const row = page.getByRole("listitem").filter({ hasText: subject });
			await expect(row.getByText(/^Assigned to Kickoff Planner by Tomasz/)).toBeVisible();
		}

		// The job whose reply waits for Tomasz shows first, with a link to the review of the reply.
		await page.getByRole("link", { name: "Jobs" }).click();
		const waiting = page.getByRole("list", { name: "Jobs that wait on me" });
		await expect(waiting.getByRole("listitem")).toHaveCount(1);
		await expect(waiting).toContainText("Waiting on your approval of the reply.");
		const assigned = page.getByRole("list", { name: "Open jobs that I assigned" });
		await expect(assigned).toContainText("Propose two times and draft an agenda.");
		await waiting.getByRole("link", { name: "Review the reply" }).click();
		await expect(page).toHaveURL(new RegExp(`/mail/approvals/${held.draft_id}$`));

		// Nadia reads the public room without a membership. She did not give the job, but she sees its chip.
		const nadiaPage = await nadia.newPage();
		await nadiaPage.goto(`/chat/${room.id}`);
		const root = nadiaPage.getByRole("listitem").filter({ hasText: "Acme asks for a kickoff" });
		await expect(root.getByText(/^Assigned to Kickoff Planner by Tomasz/)).toBeVisible();
		await expect(
			nadiaPage
				.getByRole("listitem")
				.filter({ hasText: "Unrelated: the demo build is up." })
				.getByText(/^Assigned to/),
		).toHaveCount(0);
	} finally {
		await deleteAgents(tomasz, [agent.id]);
	}
});

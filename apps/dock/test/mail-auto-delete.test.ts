import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type Actor,
	api,
	callTool,
	codeOf,
	createActor,
	fakeEmailService,
	inject,
	PASSWORD,
	rawMessage,
	seedOrg,
	sentMail,
} from "./helpers.ts";

// Auto delete: Asterra erases mail that stayed in Trash or Spam for a number of days. An owner or an admin turns it
// on for each mailbox, and can let the mailboxes of people and the team mailboxes choose their own setting.

let owner: Actor;
let ada: Actor;
let bot: Actor;

beforeEach(async () => {
	({ owner, ada, bot } = await seedOrg());
});

const DAY = 24 * 60 * 60 * 1000;

const setOrg = (enabled: boolean, days: number, allow_override = false) =>
	owner.call("mail.update_org_settings", { auto_delete: { enabled, days, allow_override } });

const mailbox = (id: string) => env.MAILBOX.get(env.MAILBOX.idFromName(id));

/** Delivers one message from outside to Ada, and returns its thread. `spam` gives it a DMARC failure. */
async function receive(subject: string, options: { spam?: boolean; inReplyTo?: string; date?: Date } = {}) {
	const to = "ada@dock.test";
	await inject(
		rawMessage({
			from: "sender@outside.example",
			to,
			subject,
			messageId: `<${subject.replace(/\W/g, "-")}@outside.example>`,
			text: `Body of ${subject}.`,
			...(options.date ? { date: options.date } : {}),
			...(options.inReplyTo ? { inReplyTo: options.inReplyTo } : {}),
			...(options.spam
				? { headers: [["Authentication-Results", "mx.cloudflare.net; dmarc=fail header.from=outside.example"]] }
				: {}),
		}),
		to,
	);
	const { threads } = await ada.call("mail.list_threads", { query: "in:anywhere" });
	return threads.find((thread) => thread.subject === subject)?.id as string;
}

const trash = (actor: Actor, id: string, mailbox_id?: string) =>
	actor.call("mail.modify_threads", { thread_ids: [id], add_label_ids: ["TRASH"], ...(mailbox_id && { mailbox_id }) });

/** Moves the mail in Trash and Spam `days` into the past. */
const passDays = (id: string, days: number) =>
	runInDurableObject(mailbox(id), (_instance, state) => {
		state.storage.sql.exec("UPDATE messages SET binned_at = binned_at - ?", days * DAY);
	});

/** Runs the daily look of the mailbox now. The runtime can start a due alarm by itself, so this waits for its end. */
async function look(id: string) {
	const box = mailbox(id);
	await runInDurableObject(box, (_instance, state) => {
		state.storage.sql.exec("DELETE FROM meta WHERE key = 'auto_delete_next_at'");
	});
	await vi.waitFor(
		async () => {
			await runInDurableObject(box, (_instance, state) => state.storage.setAlarm(Date.now() + DAY));
			await runDurableObjectAlarm(box);
			const waits = await runInDurableObject(box, (_instance, state) => {
				const sql = state.storage.sql;
				const due = sql.exec("SELECT 1 FROM blob_deletes WHERE next_attempt_at <= ?", Date.now()).toArray().length;
				const next = sql.exec("SELECT value FROM meta WHERE key = 'auto_delete_next_at'").toArray()[0]?.value;
				const binned = sql.exec("SELECT 1 FROM messages WHERE binned_at IS NOT NULL LIMIT 1").toArray().length;
				return due > 0 || (binned > 0 && Number(next ?? 0) <= Date.now());
			});
			if (waits) throw new Error("the look did not end");
		},
		{ timeout: 5000, interval: 20 },
	);
}

const everything = async (actor: Actor, mailbox_id?: string) =>
	(await actor.call("mail.list_threads", { query: "in:anywhere", ...(mailbox_id && { mailbox_id }) })).threads
		.map((thread) => thread.subject)
		.sort();

const rawObjects = async (id: string) => (await env.BLOBS.list({ prefix: `mail/raw/${id}/` })).objects.length;

/** The audit lines that the Worker wrote while `run` ran. */
async function auditLines(run: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
	const spy = vi.spyOn(console, "log");
	try {
		await run();
		return spy.mock.calls
			.map(([line]) => (typeof line === "string" && line.startsWith("{") ? JSON.parse(line) : null))
			.filter((line): line is Record<string, unknown> => line?.audit === true);
	} finally {
		spy.mockRestore();
	}
}

async function createSupport(): Promise<string> {
	const { team_mailbox } = await owner.call("directory.create_team_mailbox", {
		display_name: "Support",
		address: "support@dock.test",
		member_ids: [ada.id, owner.id, bot.id],
	});
	return team_mailbox.id;
}

describe("the auto delete setting", () => {
	it("is off at the start, and an admin sets it for the organization with one audit line", async () => {
		expect((await owner.call("mail.get_org_settings")).auto_delete).toEqual({
			enabled: false,
			days: 30,
			allow_override: false,
		});
		expect((await ada.call("mail.get_mailbox_settings")).auto_delete).toEqual({
			mode: "inherit",
			days: null,
			org_default: { enabled: false, days: 30 },
			can_override: false,
			effective_days: null,
		});
		const lines = await auditLines(() => setOrg(true, 14, true));
		expect(lines).toEqual([expect.objectContaining({ target: "auto_delete", code: "14,override", actor: owner.id })]);
		// A change of a different setting keeps it.
		const other = await owner.call("mail.update_org_settings", { pending_drafts: { expire_days: 5 } });
		expect(other.auto_delete).toEqual({ enabled: true, days: 14, allow_override: true });

		expect(await codeOf(setOrg(true, 0))).toBe("invalid");
		expect(await codeOf(setOrg(true, 3651))).toBe("invalid");
		const input = { auto_delete: { enabled: false, days: 30, allow_override: false } };
		expect(await codeOf(ada.call("mail.update_org_settings", input))).toBe("forbidden");
		expect(await codeOf(bot.call("mail.update_org_settings", input))).toBe("forbidden");
	});

	it("lets a mailbox choose only while the organization permits it, and keeps the choice", async () => {
		const seven = { auto_delete: { mode: "on" as const, days: 7 } };
		await setOrg(true, 30);
		expect(await codeOf(ada.call("mail.update_mailbox_settings", seven))).toBe("forbidden");

		await setOrg(false, 30, true);
		// Through MCP too. A mailbox can turn it on while the default is off.
		const tool = await callTool(ada.key, "mail_update_mailbox_settings", seven);
		expect(tool.structuredContent).toMatchObject({
			auto_delete: { mode: "on", days: 7, can_override: true, effective_days: 7 },
		});
		await setOrg(true, 30);
		expect((await ada.call("mail.get_mailbox_settings")).auto_delete).toMatchObject({
			mode: "on",
			days: 7,
			can_override: false,
			effective_days: 30,
		});
		await setOrg(true, 30, true);
		expect((await ada.call("mail.get_mailbox_settings")).auto_delete.effective_days).toBe(7);
		const lines = await auditLines(() => ada.call("mail.update_mailbox_settings", { auto_delete: { mode: "off" } }));
		expect(lines).toEqual([expect.objectContaining({ target: ada.id, code: "auto_delete_off" })]);
		expect((await ada.call("mail.get_mailbox_settings")).auto_delete.effective_days).toBeNull();

		// The days belong to the mode on.
		expect(await codeOf(ada.call("mail.update_mailbox_settings", { auto_delete: { mode: "on" } }))).toBe("invalid");
		expect(await codeOf(ada.call("mail.update_mailbox_settings", { auto_delete: { mode: "off", days: 3 } }))).toBe(
			"invalid",
		);
	});

	it("gives the choice to the people of a mailbox, and never to an agent, a service account or a delegate", async () => {
		await setOrg(true, 30, true);
		const off = { auto_delete: { mode: "off" as const } };
		const { principal } = await owner.call("directory.create_service_account", {
			display_name: "Backup job",
			address: "job@dock.test",
			description: "Reads the mail",
			sponsor_id: ada.id,
		});
		const { api_key } = await owner.call("account.create_api_key", { principal_id: principal.id, label: "job" });
		const service = { call: api(api_key.secret) };
		for (const actor of [bot, service]) {
			expect(await codeOf(actor.call("mail.update_mailbox_settings", off))).toBe("forbidden");
			expect((await actor.call("mail.get_mailbox_settings")).auto_delete).toMatchObject({
				can_override: false,
				effective_days: 30,
			});
		}
		// An owner reads the setting of an agent, and does not change it there.
		expect((await owner.call("mail.get_mailbox_settings", { mailbox_id: bot.id })).auto_delete.can_override).toBe(
			false,
		);
		expect(await codeOf(owner.call("mail.update_mailbox_settings", { mailbox_id: bot.id, ...off }))).toBe("forbidden");

		const support = await createSupport();
		expect(await codeOf(bot.call("mail.update_mailbox_settings", { mailbox_id: support, ...off }))).toBe("forbidden");
		await ada.call("mail.update_mailbox_settings", { mailbox_id: support, ...off });
		const shared = await owner.call("mail.get_mailbox_settings", { mailbox_id: support });
		expect(shared.auto_delete).toMatchObject({ mode: "off", effective_days: null });

		const ben = await createActor(owner, {
			kind: "human",
			display_name: "Ben",
			address: "ben@dock.test",
			password: PASSWORD,
		});
		await ada.call("mail.set_delegate", { principal_id: ben.id, scopes: ["mail.read", "mail.modify"] });
		expect(await codeOf(ben.call("mail.update_mailbox_settings", { mailbox_id: ada.id, ...off }))).toBe("forbidden");
	});
});

describe("the erase of mail", () => {
	it("erases mail that was in Trash or Spam for the days, with its raw object, and keeps the other mail", async () => {
		await receive("Inbox mail");
		const archived = await receive("Archived mail");
		await ada.call("mail.modify_threads", { thread_ids: [archived], remove_label_ids: ["INBOX"] });
		const trashed = await receive("Old trash");
		await trash(ada, trashed);
		await receive("Old spam", { spam: true });
		await passDays(ada.id, 30);
		// This message goes to Trash later than the others.
		await trash(ada, await receive("New trash"));
		await setOrg(true, 30);
		const before = await ada.call("mail.get_profile");
		expect(await rawObjects(ada.id)).toBe(5);

		const lines = await auditLines(() => look(ada.id));
		expect(lines).toEqual([
			expect.objectContaining({ op: "mail.auto_delete", actor: "system", target: ada.id, code: "erased_2" }),
		]);
		expect(await everything(ada)).toEqual(["Archived mail", "Inbox mail", "New trash"]);
		expect(await codeOf(ada.call("mail.get_thread", { thread_id: trashed }))).toBe("not_found");
		expect((await ada.call("mail.list_threads", { query: "in:anywhere Body" })).threads).toHaveLength(3);
		expect(await rawObjects(ada.id)).toBe(3);
		// An open client gets its lists again.
		expect((await ada.call("mail.get_profile")).version).toBeGreaterThan(before.version);
		const rows = await runInDurableObject(mailbox(ada.id), (_instance, state) =>
			["threads", "messages", "messages_fts"].map(
				(table) => state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n,
			),
		);
		expect(rows).toEqual([3, 3, 3]);
	});

	it("erases nothing while it is off, while Mail is off, and before the days end", async () => {
		await trash(ada, await receive("Trash"));
		await passDays(ada.id, 400);
		await look(ada.id);
		expect(await everything(ada)).toEqual(["Trash"]);

		await setOrg(true, 30);
		await owner.call("directory.update_service_settings", { mail: false });
		await look(ada.id);
		await owner.call("directory.update_service_settings", { mail: true });
		expect(await everything(ada)).toEqual(["Trash"]);

		await setOrg(true, 401);
		await look(ada.id);
		expect(await everything(ada)).toEqual(["Trash"]);
		await passDays(ada.id, 1);
		await look(ada.id);
		expect(await everything(ada)).toEqual([]);
	});

	it("follows the choice of each mailbox, and the organization for an agent", async () => {
		await setOrg(true, 30, true);
		const support = await createSupport();
		await ada.call("mail.update_mailbox_settings", { mailbox_id: support, auto_delete: { mode: "off" } });
		await ada.call("mail.update_mailbox_settings", { auto_delete: { mode: "on", days: 5 } });

		await trash(ada, await receive("For Ada"));
		await inject(
			rawMessage({ from: "a@outside.example", to: "support@dock.test", subject: "Team" }),
			"support@dock.test",
		);
		const [team] = (await ada.call("mail.list_threads", { mailbox_id: support })).threads;
		await trash(ada, team?.id as string, support);
		await inject(rawMessage({ from: "a@outside.example", to: bot.address, subject: "Agent" }), bot.address);
		const [agent] = (await bot.call("mail.list_threads", {})).threads;
		await trash(bot, agent?.id as string);

		const passAll = async (days: number) => {
			for (const id of [ada.id, support, bot.id]) {
				await passDays(id, days);
				await look(id);
			}
		};
		await passAll(5);
		expect(await everything(ada)).toEqual([]);
		expect(await everything(bot)).toEqual(["Agent"]);
		await passAll(25);
		expect(await everything(bot)).toEqual([]);
		expect(await everything(ada, support)).toEqual(["Team"]);

		// The choice stops to count when the organization takes it back.
		await setOrg(true, 30, false);
		await passAll(0);
		expect(await everything(ada, support)).toEqual([]);
	});

	it("starts the days again after a restore from Trash, and keeps them when spam goes to Trash", async () => {
		await setOrg(true, 30);
		const rescued = await receive("Rescued");
		const spam = await receive("Spam", { spam: true });
		await trash(ada, rescued);
		await passDays(ada.id, 29);
		await ada.call("mail.modify_threads", { thread_ids: [rescued], remove_label_ids: ["TRASH"] });
		await ada.call("mail.modify_threads", { thread_ids: [spam], add_label_ids: ["TRASH"], remove_label_ids: ["SPAM"] });
		await trash(ada, rescued);
		await passDays(ada.id, 1);
		await look(ada.id);
		expect(await everything(ada)).toEqual(["Rescued"]);
	});

	it("erases one message of a thread and keeps the new mail of that thread", async () => {
		await setOrg(true, 30);
		const thread = await receive("Topic");
		await trash(ada, thread);
		await passDays(ada.id, 30);
		await receive("Re: Topic", { inReplyTo: "<Topic@outside.example>" });
		await look(ada.id);
		const kept = await ada.call("mail.get_thread", { thread_id: thread });
		expect(kept.messages.map((message) => message.subject)).toEqual(["Re: Topic"]);
	});

	it("waits for the delivery of a sent message in Trash", async () => {
		await setOrg(true, 1);
		const email = await fakeEmailService(ada.id);
		email.fail = new Error("try again later");
		const sent = sentMail(await ada.call("mail.send", { to: ["x@outside.example"], subject: "Offer", text: "Hi." }));
		await trash(ada, sent.thread_id);
		await runInDurableObject(mailbox(ada.id), (_instance, state) =>
			state.storage.sql.exec("UPDATE outbox SET next_attempt_at = ?", Date.now() + DAY),
		);
		await passDays(ada.id, 2);
		await look(ada.id);
		expect(await everything(ada)).toEqual(["Offer"]);
		email.fail = null;
		await runInDurableObject(mailbox(ada.id), (_instance, state) =>
			state.storage.sql.exec("UPDATE outbox SET next_attempt_at = 0"),
		);
		await look(ada.id);
		expect(email.sent).toHaveLength(1);
		expect(await everything(ada)).toEqual([]);
	});

	it("erases more than one batch, and tries the delete of a raw object again after a failure of R2", async () => {
		await setOrg(true, 30);
		await trash(ada, await receive("First"));
		// Copies of the row: 120 messages are more than one batch.
		await runInDurableObject(mailbox(ada.id), (instance, state) => {
			const sql = state.storage.sql;
			const columns = sql
				.exec<{ name: string }>("SELECT name FROM pragma_table_info('messages')")
				.toArray()
				.map((column) => column.name)
				.filter((name) => !["seq", "id", "content_hash", "raw_key"].includes(name))
				.join(", ");
			for (let i = 1; i < 120; i++) {
				sql.exec(
					`INSERT INTO messages (id, content_hash, raw_key, ${columns})
					SELECT id || ?1, content_hash || ?1, raw_key || ?1, ${columns} FROM messages WHERE seq = 1`,
					`-${i}`,
				);
			}
			sql.exec("INSERT OR IGNORE INTO message_labels (message_seq, label_id) SELECT seq, 'TRASH' FROM messages");
			const boxed = instance as unknown as { env: Env };
			boxed.env = {
				...boxed.env,
				BLOBS: { delete: () => Promise.reject(new Error("R2 is down")) } as unknown as R2Bucket,
			};
		});
		await passDays(ada.id, 30);
		await look(ada.id);
		const waiting = () =>
			runInDurableObject(mailbox(ada.id), (_instance, state) => {
				const count = (table: string) =>
					state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n;
				return { messages: count("messages"), blobs: count("blob_deletes") };
			});
		expect(await waiting()).toEqual({ messages: 0, blobs: 120 });
		expect(await rawObjects(ada.id)).toBe(1);

		await evictDurableObject(mailbox(ada.id));
		await runInDurableObject(mailbox(ada.id), (_instance, state) =>
			state.storage.sql.exec("UPDATE blob_deletes SET next_attempt_at = 0"),
		);
		await look(ada.id);
		expect((await waiting()).blobs).toBe(0);
		expect(await rawObjects(ada.id)).toBe(0);
	});

	it("erases nothing when the directory does not answer, and tries again after one hour", async () => {
		await setOrg(true, 30);
		await trash(ada, await receive("Trash"));
		await passDays(ada.id, 400);
		await runInDurableObject(mailbox(ada.id), (instance) => {
			const boxed = instance as unknown as { env: Env };
			const down = () => {
				throw new Error("D1 is down");
			};
			boxed.env = { ...boxed.env, DIRECTORY: { prepare: down, batch: down } as unknown as D1Database };
		});
		await look(ada.id);
		const next = await runInDurableObject(mailbox(ada.id), (_instance, state) =>
			Number(state.storage.sql.exec("SELECT value FROM meta WHERE key = 'auto_delete_next_at'").one().value),
		);
		expect(next - Date.now()).toBeGreaterThan(0);
		expect(next - Date.now()).toBeLessThanOrEqual(DAY / 24);
		expect(await everything(ada)).toEqual(["Trash"]);
	});

	it("keeps the mail of a deleted person, so an undelete finds it", async () => {
		await setOrg(true, 30);
		await trash(ada, await receive("Trash"));
		await passDays(ada.id, 400);
		// Ada sponsors the agent, and the directory deletes no sponsor of an agent.
		for (const { id } of [bot, ada]) {
			await owner.call("directory.archive_principal", { principal_id: id });
			await owner.call("directory.delete_principal", { principal_id: id });
		}
		await look(ada.id);
		const messages = await runInDurableObject(
			mailbox(ada.id),
			(_instance, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM messages").one().n,
		);
		expect(messages).toBe(1);
		expect(await rawObjects(ada.id)).toBe(1);
	});

	it("keeps the raw object of a message that arrives again while the delete of the old one waits", async () => {
		await setOrg(true, 30);
		// The Date header is in the bytes, so the two messages need the same date.
		const date = new Date();
		await trash(ada, await receive("Again", { date }));
		await passDays(ada.id, 30);
		// R2 fails, so the delete of the raw object waits.
		await runInDurableObject(mailbox(ada.id), (instance) => {
			const boxed = instance as unknown as { env: Env };
			const down = { delete: () => Promise.reject(new Error("R2 is down")) } as unknown as R2Bucket;
			boxed.env = { ...boxed.env, BLOBS: down };
		});
		await look(ada.id);
		expect(await everything(ada)).toEqual([]);

		// The same bytes have the same key.
		await receive("Again", { date });
		expect(await rawObjects(ada.id)).toBe(1);
		await evictDurableObject(mailbox(ada.id));
		await runInDurableObject(mailbox(ada.id), (_instance, state) =>
			state.storage.sql.exec("UPDATE blob_deletes SET next_attempt_at = 0"),
		);
		await look(ada.id);
		expect(await everything(ada)).toEqual(["Again"]);
		expect(await rawObjects(ada.id)).toBe(1);
	});

	it("gives the mail in Trash from before the upgrade all its days", async () => {
		await setOrg(true, 30);
		await trash(ada, await receive("Old trash"));
		await receive("Inbox mail");
		await runInDurableObject(mailbox(ada.id), (_instance, state) => {
			const sql = state.storage.sql;
			sql.exec("DROP INDEX messages_binned");
			sql.exec("ALTER TABLE messages DROP COLUMN binned_at");
			sql.exec("DROP TABLE blob_deletes");
			sql.exec("DELETE FROM meta WHERE key = 'auto_delete_next_at'");
			sql.exec("UPDATE meta SET value = '12' WHERE key = 'schema_version'");
		});
		await evictDurableObject(mailbox(ada.id));
		await look(ada.id);
		expect(await everything(ada)).toEqual(["Inbox mail", "Old trash"]);
		await passDays(ada.id, 30);
		await look(ada.id);
		expect(await everything(ada)).toEqual(["Inbox mail"]);
	});
});

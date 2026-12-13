import type { Mailbox } from "@asterra/contracts";
import { isAgentMailbox, mailboxKindOf } from "../../routes.ts";

/** One mailbox in the sidebar. Under it, the sidebar shows its folders and labels when it is expanded. */
export interface MailboxEntry {
	/** The id of the mailbox in the paths, or null for the own mailbox of the person. */
	id: string | null;
	/** The key of the expanded state: the id, or "own" for the own mailbox. */
	key: string;
	name: string;
	address: string | null;
	kind: Mailbox["kind"];
	/** True for the mailbox of a service account. Its kind is `agent`. */
	service: boolean;
}

const OWN_KEY = "own";

/** The key of the expanded state of a mailbox. */
export function mailboxKey(mailboxId: string | null): string {
	return mailboxId ?? OWN_KEY;
}

/**
 * True when the sidebar shows the folders and labels of the mailbox. The person can expand or collapse
 * each mailbox. Until they do, only the open mailbox is expanded. `overview` is true on the overview of Mail:
 * the page shows each mailbox, so no mailbox is expanded there until the person expands one.
 */
export function isExpanded(
	entry: MailboxEntry,
	current: string | null,
	expanded: Readonly<Record<string, boolean>>,
	overview = false,
): boolean {
	return expanded[entry.key] ?? (!overview && entry.id === current);
}

/** The name of a mailbox that is not in the list of the mailboxes yet, by its kind. */
export function fallbackMailboxName(mailboxId: string): string {
	const kind = mailboxKindOf(mailboxId);
	return kind === "agent" ? "Agent mailbox" : kind === "delegated" ? "Mailbox" : "Team mailbox";
}

/**
 * The mailboxes of the sidebar: "My mailbox" first, then the shared (team) mailboxes, then the mailboxes of
 * the people who let the person use them (delegated), then the agent mailboxes. Each one is a row that the
 * person can expand to show its folders and labels.
 *
 * Null when the person has only their own mailbox: the sidebar then shows the folders and labels with
 * no mailbox rows. A deep link can open a different mailbox before the list loads, or after the access
 * ended. That mailbox then gets a row with `currentName`, so its folders show, and "My mailbox" is the
 * way back.
 */
export function mailboxNav(
	mailboxes: readonly Mailbox[] | null,
	current: string | null,
	currentName: string | null,
): MailboxEntry[] | null {
	const list = mailboxes ?? [];
	const own = list.find((mailbox) => mailbox.kind === "personal");
	// The views of a mailbox read it. A shared mailbox that the person can only send from has no row.
	const readable = list.filter((mailbox) => mailbox.scopes.includes("mail.read"));
	const others = [
		...readable.filter((mailbox) => mailbox.kind === "team"),
		...readable.filter((mailbox) => mailbox.kind === "delegated"),
		...readable.filter((m) => m.kind === "agent"),
	];
	if (others.length === 0 && current === null) return null;
	const entries: MailboxEntry[] = [
		{
			id: null,
			key: OWN_KEY,
			name: "My mailbox",
			address: own?.address ?? null,
			kind: "personal",
			service: own?.service ?? false,
		},
		...others.map((mailbox) => ({
			id: mailbox.id,
			key: mailbox.id,
			name: mailbox.display_name,
			address: mailbox.address,
			kind: mailbox.kind,
			service: mailbox.service,
		})),
	];
	if (current !== null && !others.some((mailbox) => mailbox.id === current)) {
		entries.push({
			id: current,
			key: current,
			name: currentName ?? fallbackMailboxName(current),
			address: null,
			kind: mailboxKindOf(current),
			service: false,
		});
	}
	return entries;
}

/** What the person can do in the open mailbox, other than read it. */
export interface MailboxRights {
	/** Change the mailbox: labels, the read state, archive, trash and stars (`mail.modify`). */
	modify: boolean;
	/** Send from the address of the mailbox (`mail.send`). */
	send: boolean;
}

/**
 * The rights of the person in a mailbox of the mail views. `mailboxId` is null for the own mailbox, where
 * the person has each right. In the mailbox of an agent, an owner or an admin has none. In a shared (team)
 * mailbox, the scopes of the membership decide, and in the mailbox of a different person, the scopes that
 * the person gave. A mailbox that is not in the list yet has each right, so
 * the views do not hide an action while the list loads: the server refuses a call without its scope.
 */
export function mailboxRights(mailboxes: readonly Mailbox[] | null, mailboxId: string | null): MailboxRights {
	if (mailboxId === null) return { modify: true, send: true };
	if (isAgentMailbox(mailboxId)) return { modify: false, send: false };
	const listed = mailboxes?.find((mailbox) => mailbox.id === mailboxId);
	if (!listed) return { modify: true, send: true };
	return { modify: listed.scopes.includes("mail.modify"), send: listed.scopes.includes("mail.send") };
}

/**
 * The text of the notice above the list of a mailbox with fewer rights, or null with each right. `mailbox`
 * is the words for the mailbox in the text: "this shared mailbox" by default. The mailbox of an agent has its
 * own notice.
 */
export function rightsNotice(rights: MailboxRights, mailbox = "this shared mailbox"): string | null {
	if (rights.modify && rights.send) return null;
	if (rights.modify) return `You can read and change ${mailbox}. You cannot send from it.`;
	if (rights.send) {
		return `You can read ${mailbox} and send from it. You cannot change it, and the conversations that you open stay unread.`;
	}
	return `You can read ${mailbox}. You cannot change it or send from it, and the conversations that you open stay unread.`;
}

/** An address that the person can send from: the From of the composer. */
export interface FromOption {
	/** The id of a team mailbox or of a delegated mailbox, or null for the own mailbox of the person. */
	id: string | null;
	display_name: string;
	address: string;
	/** True for an alias of the mailbox, false for its primary address. */
	alias: boolean;
}

/** The key of a From in a list: the mailbox and the address, because a mailbox can have aliases. */
export function fromKey(option: { id: string | null; address: string }): string {
	return `${mailboxKey(option.id)} ${option.address}`;
}

/**
 * The addresses that the person can send from: the own address first, then the address of each team mailbox
 * and each delegated mailbox with `mail.send`. The aliases of a mailbox come after its primary address.
 * Nobody sends from the mailbox of an agent. `open` is the open team mailbox or delegated mailbox when the
 * person can send from it: it is in the result also before the list of the mailboxes loads, as
 * `mailboxRights` allows.
 */
export function fromOptions(
	mailboxes: readonly Mailbox[] | null,
	own: { display_name: string; address: string },
	open: Omit<FromOption, "alias"> | null,
): FromOption[] {
	const list = mailboxes ?? [];
	const personal = list.find((mailbox) => mailbox.kind === "personal");
	const withAliases = (id: string | null, mailbox: { display_name: string; address: string; aliases?: string[] }) => [
		{ id, display_name: mailbox.display_name, address: mailbox.address, alias: false },
		...(mailbox.aliases ?? []).map((address) => ({ id, display_name: mailbox.display_name, address, alias: true })),
	];
	const options: FromOption[] = [
		...withAliases(null, personal ?? own),
		...list
			.filter(
				(mailbox) => (mailbox.kind === "team" || mailbox.kind === "delegated") && mailbox.scopes.includes("mail.send"),
			)
			.flatMap((mailbox) => withAliases(mailbox.id, mailbox)),
	];
	if (open?.id && !options.some((option) => option.id === open.id)) options.push({ ...open, alias: false });
	return options;
}

/**
 * The From of a new message in the open mailbox: the id of a team mailbox or of a delegated mailbox, or null
 * for the own mailbox.
 * `defaults` is `default_from` of `mail.get_settings`: its keys and values are mailbox ids, with the id of the
 * person for the own mailbox. A saved value counts only while it is in `options`, so a membership that ended
 * or lost `mail.send` gives the default. The default is the open mailbox, or the own mailbox when the person
 * cannot send from the open mailbox.
 */
export function defaultFromId(
	openId: string | null,
	defaults: Readonly<Record<string, string>>,
	options: readonly FromOption[],
	ownId: string,
): string | null {
	const saved = defaults[openId ?? ownId];
	const savedId = saved === ownId ? null : saved;
	if (savedId !== undefined && options.some((option) => option.id === savedId)) return savedId;
	return options.some((option) => option.id === openId) ? openId : null;
}

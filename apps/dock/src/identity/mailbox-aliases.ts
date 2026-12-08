import { MAILBOX_ALIAS_LIMITS } from "@asterra/contracts";
import { OperationError } from "../platform/index.ts";
import { isAdmin } from "./access.ts";
import type { AuthContext } from "./auth.ts";
import { conflictOf, getPrincipal, normalizeAddress } from "./store.ts";
import { isTeamMailboxId, resolveMailboxAddress } from "./team-mailboxes.ts";

/**
 * Mailbox aliases: extra addresses that receive mail for a mailbox. The alias of the own mailbox of a
 * principal is a row of `addresses` with `is_primary = 0`. The alias of a team mailbox is a row of
 * `team_mailbox_aliases`. Triggers in D1 (migration 0040) keep each address in one place only.
 */
export interface MailboxAliasRecord {
	address: string;
	created_at: string;
}

/** The aliases of a mailbox, the oldest first. A mailbox that does not exist has none. */
export async function listMailboxAliases(db: D1Database, mailboxId: string): Promise<MailboxAliasRecord[]> {
	const statement = isTeamMailboxId(mailboxId)
		? db.prepare(
				"SELECT address, created_at FROM team_mailbox_aliases WHERE mailbox_id = ? ORDER BY created_at, address",
			)
		: db.prepare(
				"SELECT address, created_at FROM addresses WHERE principal_id = ? AND is_primary = 0 ORDER BY created_at, address",
			);
	const { results } = await statement.bind(mailboxId).all<MailboxAliasRecord>();
	return results;
}

/**
 * The aliases of each mailbox in `mailboxIds`, the oldest first. A mailbox without aliases is not in the map.
 * Two queries for the whole list: one for the principals and one for the team mailboxes. Each query binds
 * the ids as one JSON array, so a long list does not go past the limit of bound parameters of D1.
 */
export async function aliasesOfMailboxes(
	db: D1Database,
	mailboxIds: readonly string[],
): Promise<Map<string, string[]>> {
	const result = new Map<string, string[]>();
	const teams = mailboxIds.filter(isTeamMailboxId);
	const principals = mailboxIds.filter((id) => !isTeamMailboxId(id));
	const read = async (ids: string[], sql: string) => {
		if (ids.length === 0) return;
		const { results } = await db.prepare(sql).bind(JSON.stringify(ids)).all<{ mailbox_id: string; address: string }>();
		for (const row of results) result.set(row.mailbox_id, [...(result.get(row.mailbox_id) ?? []), row.address]);
	};
	await Promise.all([
		read(
			principals,
			"SELECT principal_id AS mailbox_id, address FROM addresses WHERE is_primary = 0 AND principal_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, address",
		),
		read(
			teams,
			"SELECT mailbox_id, address FROM team_mailbox_aliases WHERE mailbox_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, address",
		),
	]);
	return result;
}

/**
 * The address that mail from a mailbox comes from: its primary address when `requested` is undefined or is
 * the primary address, else the alias. Throws `invalid` when the address is not the primary address or an
 * alias of the mailbox. An address with a +tag is neither.
 */
export async function fromAddressOf(
	db: D1Database,
	mailbox: { id: string; address: string },
	requested: string | undefined,
): Promise<string> {
	if (requested === undefined) return mailbox.address;
	// The address as it is, in lowercase. A +tag is not an address of the mailbox: mail to it only reaches it.
	const normalized = requested.trim().toLowerCase();
	if (normalized === mailbox.address.toLowerCase()) return mailbox.address;
	const holder = normalizeAddress(normalized) === normalized ? await resolveMailboxAddress(db, normalized) : null;
	if (holder?.id !== mailbox.id) {
		throw new OperationError(
			"invalid",
			`${normalized} is not an address of this mailbox. Use its primary address or one of its aliases (directory.list_mailbox_aliases).`,
		);
	}
	return normalized;
}

/**
 * True when the caller can learn who has an address: an owner or an admin whose credential holds
 * `directory.read`. That scope reads each mailbox and its aliases. A token with `directory.write` only can
 * create a mailbox or an alias, but it must not learn the names of the directory from a conflict.
 */
export function canNameAddressHolder(caller: AuthContext): boolean {
	return isAdmin(caller) && caller.scopes.has("directory.read");
}

/**
 * A message that names the mailbox that has an address, or null when no mailbox has it. Give it only to a
 * caller for which `canNameAddressHolder` is true. The message gives the primary address of the holder, and
 * tells if the address is an alias and if the holder is archived.
 */
export async function addressHolderText(db: D1Database, address: string): Promise<string | null> {
	const normalized = normalizeAddress(address);
	const holder = await resolveMailboxAddress(db, normalized);
	if (!holder) return null;
	let name = `the shared mailbox ${holder.display_name}`;
	let archived = false;
	if (holder.kind !== "team") {
		const principal = await getPrincipal(db, holder.id);
		if (principal?.service) name = `the service account ${holder.display_name}`;
		else if (principal?.kind === "agent") name = `the agent ${holder.display_name}`;
		else name = holder.display_name;
		archived = principal?.archived_at != null;
	}
	const label = `${name} (${holder.address}${archived ? ", archived" : ""})`;
	return holder.address === normalized ? `That address belongs to ${label}.` : `That address is an alias of ${label}.`;
}

/**
 * Throws `conflict` with a message that names the holder when a mailbox has the address. For a caller that
 * cannot learn the holder (`canNameAddressHolder`), it does nothing: the insert then gives the message of
 * `conflictOf`, which does not name the holder. The insert also does the unique check for a parallel request
 * that takes the address first.
 */
export async function assertAddressFree(db: D1Database, caller: AuthContext, address: string): Promise<void> {
	if (!canNameAddressHolder(caller)) return;
	const holder = await addressHolderText(db, address);
	if (holder) throw new OperationError("conflict", holder);
}

/**
 * The result of an add:
 * - `added`: the mailbox has the new alias.
 * - `exists`: the mailbox had the alias before. Nothing changed.
 * - `primary`: the address is the primary address of the mailbox.
 * - `taken`: a different mailbox has the address.
 * - `full`: the mailbox has the most aliases that it can have.
 * - `gone`: the mailbox does not exist, or a directory reset is in progress.
 */
export type AddAliasResult = "added" | "exists" | "primary" | "taken" | "full" | "gone";

/**
 * Adds an alias to a mailbox. The insert does the checks again in its statement, so two parallel calls cannot
 * go past the limit. The unique keys and the triggers stop an insert of an address that a parallel call
 * took after the first check. The function then reads the holder again: the same mailbox gives `exists`, as
 * a later call does, and a different mailbox gives `taken`.
 * The caller makes sure that the domain is saved. The trigger of the domain does the check again.
 */
export async function addMailboxAlias(
	db: D1Database,
	mailboxId: string,
	address: string,
	createdBy: string,
): Promise<AddAliasResult> {
	const normalized = normalizeAddress(address);
	const held = async (): Promise<"taken" | "primary" | "exists" | null> => {
		const holder = await resolveMailboxAddress(db, normalized);
		if (!holder) return null;
		if (holder.id !== mailboxId) return "taken";
		return holder.address === normalized ? "primary" : "exists";
	};
	const before = await held();
	if (before) return before;
	const now = new Date().toISOString();
	const statement = isTeamMailboxId(mailboxId)
		? db
				.prepare(
					`INSERT INTO team_mailbox_aliases (address, mailbox_id, created_by, created_at)
					SELECT ?1, ?2, ?3, ?4
					WHERE EXISTS (SELECT 1 FROM team_mailboxes WHERE id = ?2)
					AND NOT EXISTS (SELECT 1 FROM setup_lock WHERE token IS NOT NULL)
					AND (SELECT COUNT(*) FROM team_mailbox_aliases WHERE mailbox_id = ?2) < ?5`,
				)
				.bind(normalized, mailboxId, createdBy, now, MAILBOX_ALIAS_LIMITS.aliases)
		: db
				.prepare(
					`INSERT INTO addresses (address, principal_id, is_primary, created_at)
					SELECT ?1, ?2, 0, ?3
					WHERE EXISTS (SELECT 1 FROM principals WHERE id = ?2 AND deleted_at IS NULL)
					AND NOT EXISTS (SELECT 1 FROM setup_lock WHERE token IS NOT NULL)
					AND (SELECT COUNT(*) FROM addresses WHERE principal_id = ?2 AND is_primary = 0) < ?4`,
				)
				.bind(normalized, mailboxId, now, MAILBOX_ALIAS_LIMITS.aliases);
	let changes: number;
	try {
		changes = (await statement.run()).meta.changes;
	} catch (error) {
		const conflict = conflictOf(error);
		// A parallel call took the address after the check above. Read the holder again.
		if (conflict?.code === "conflict") {
			const after = await held();
			if (after) return after;
		}
		throw conflict ?? error;
	}
	if (changes === 1) return "added";
	// The guards of the insert stopped it. A parallel call can have added this alias as the last one that the
	// mailbox can have, so read the holder again before the limit.
	const after = await held();
	if (after) return after;
	const aliases = await listMailboxAliases(db, mailboxId);
	return aliases.length >= MAILBOX_ALIAS_LIMITS.aliases ? "full" : "gone";
}

/**
 * Removes an alias from a mailbox. Returns false when the mailbox does not have the alias. The statement
 * never removes the primary address of a principal.
 */
export async function removeMailboxAlias(db: D1Database, mailboxId: string, address: string): Promise<boolean> {
	const statement = isTeamMailboxId(mailboxId)
		? db.prepare("DELETE FROM team_mailbox_aliases WHERE address = ? AND mailbox_id = ?")
		: db.prepare("DELETE FROM addresses WHERE address = ? AND principal_id = ? AND is_primary = 0");
	const result = await statement.bind(normalizeAddress(address), mailboxId).run();
	return result.meta.changes === 1;
}

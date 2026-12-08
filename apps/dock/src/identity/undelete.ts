import { MAILBOX_ALIAS_LIMITS } from "@asterra/contracts";
import { OperationError } from "../platform/index.ts";
import type { CallContext } from "./auth.ts";
import { addressHolderText, canNameAddressHolder } from "./mailbox-aliases.ts";
import {
	assertPrimaryAddress,
	conflictOf,
	domainOf,
	mailDomains,
	normalizeAddress,
	principalStateRow,
	undeletePrincipal,
} from "./store.ts";

export interface UndeleteResult {
	/** False when the principal was not deleted: nothing changed. */
	undeleted: boolean;
	/** For the activity log of a service account. */
	service: boolean;
	/** The addresses that the principal got, the primary first: empty when nothing changed. */
	addresses: string[];
}

/**
 * Brings back a deleted person or agent with the given addresses (`backups.undelete_principal`). The caller checks
 * that the credential may do it. The principal comes back archived. Throws `not_found` for an id that is not in the
 * directory, `invalid` for an address that the directory cannot hold, and `conflict` for an address that a
 * different mailbox has, for a principal whose data the erase layer erased, for an agent whose sponsor is deleted,
 * and for a directory that changed during the call.
 */
export async function undeleteDeletedPrincipal(
	call: CallContext,
	input: { principal_id: string; primary_address: string; aliases: readonly string[] },
): Promise<UndeleteResult> {
	const db = call.env.DIRECTORY;
	// A raw read: a deleted principal has no address, and `getPrincipal` reads only a principal with one.
	const row = await principalStateRow(db, input.principal_id);
	if (!row) {
		throw new OperationError(
			"not_found",
			`${input.principal_id} is not in the directory of this instance. Rebuild the instance from the backup instead.`,
		);
	}
	const service = row.service === 1;
	if (row.deleted_at === null) return { undeleted: false, service, addresses: [] };
	if (row.erased_at !== null) {
		throw new OperationError(
			"conflict",
			`The data of ${input.principal_id} was erased at ${row.erased_at}. An undelete cannot bring it back. Only a rebuild of the instance from a backup brings it back.`,
		);
	}
	if (row.kind === "agent") {
		const sponsor = row.sponsor_id ? await principalStateRow(db, row.sponsor_id) : null;
		if (!sponsor || sponsor.deleted_at !== null) {
			throw new OperationError(
				"conflict",
				`The sponsor of this ${service ? "service account" : "agent"} is deleted. Bring back the sponsor first.`,
			);
		}
	}
	// A primary address with a +tag is refused, as at a create: the normalized form would hide it. The contract
	// gives each alias in the form of `directory.add_mailbox_alias`, so an alias has no +tag.
	assertPrimaryAddress(input.primary_address);
	const addresses = [input.primary_address, ...input.aliases].map(normalizeAddress);
	if (new Set(addresses).size !== addresses.length) {
		throw new OperationError("invalid", "Each address must be different, also after lowercase and without a +tag.");
	}
	if (addresses.length - 1 > MAILBOX_ALIAS_LIMITS.aliases) {
		throw new OperationError("invalid", `A mailbox can have at most ${MAILBOX_ALIAS_LIMITS.aliases} aliases.`);
	}
	const domains = await mailDomains(db);
	for (const address of addresses) {
		if (!domains.has(domainOf(address))) {
			throw new OperationError(
				"invalid",
				`The address ${address} does not use a saved mail domain. Add the domain in Admin settings first.`,
			);
		}
		// Only a caller that can read the directory learns who has the address.
		const holder = await addressHolderText(db, address);
		if (holder) {
			throw new OperationError(
				"conflict",
				canNameAddressHolder(call.caller)
					? `${address}: ${holder} Free the address first.`
					: `The address ${address} belongs to a different mailbox now. Free the address first.`,
			);
		}
	}
	let undeleted: boolean;
	try {
		undeleted = await undeletePrincipal(db, row, addresses);
	} catch (error) {
		throw conflictOf(error) ?? error;
	}
	if (!undeleted) {
		throw new OperationError(
			"conflict",
			"The directory changed during the call: the principal, its erase, its sponsor or a directory reset. Try again.",
		);
	}
	return { undeleted: true, service, addresses };
}

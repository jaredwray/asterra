// `asterra undelete --user <address>`: brings back a deleted person or agent. The delete did not erase their mail,
// drive and calendar, so the undelete alone gives them back as they were at the delete. It takes the addresses from
// the directory of a snapshot from before the delete. `asterra restore --user` can then roll the data back to that
// snapshot, but it is not necessary.
import type { BackupRecord, Owner } from "../backup/api.ts";
import type { Manifest, Repo } from "../backup/repo.ts";
import { type Context, say } from "../context.ts";
import { ApiRefusal, Refusal } from "../errors.ts";
import { type BackupFlags, instanceApiOf, openExisting } from "./backup.ts";

type Candidate = { manifest: Manifest; owner: Manifest["owners"][number] };

/**
 * The people or agents that had the address, each in the newest instance snapshot that lists it with them: the
 * snapshot that `--snapshot` names, or each instance snapshot, newest first. A snapshot after the delete has the
 * person without an address, so it does not match. A new account can have the address now, so there can be more.
 */
async function* candidatesOf(repo: Repo, snapshotId: string | undefined, address: string): AsyncGenerator<Candidate> {
	const ids = snapshotId === undefined ? (await repo.snapshots()).reverse() : [await repo.pickSnapshot(snapshotId)];
	const seen = new Set<string>();
	let found = false;
	for (const id of ids) {
		const manifest = await repo.readManifest(id);
		if (manifest.scope.type !== "instance") {
			if (snapshotId !== undefined) {
				throw new Refusal(`The snapshot ${id} is not an instance snapshot, so it has no directory.`);
			}
			continue;
		}
		for (const owner of manifest.owners) {
			if (seen.has(owner.id) || !owner.addresses.some((item) => item.toLowerCase() === address)) continue;
			seen.add(owner.id);
			found = true;
			yield { manifest, owner };
		}
	}
	if (!found) {
		throw new Refusal(
			snapshotId === undefined
				? `No instance snapshot of the repository has a person or agent with the address ${address}.`
				: `The snapshot ${snapshotId} has no person or agent with the address ${address}.`,
		);
	}
}

/**
 * The newest instance snapshot in which the principal has addresses. A person can change the addresses before the
 * delete, so the snapshot that has the address of `--user` can be older than the last state before the delete.
 */
async function newestWithAddresses(repo: Repo, found: Candidate): Promise<Manifest> {
	for (const id of (await repo.snapshots()).reverse()) {
		const manifest = await repo.readManifest(id);
		if (manifest.scope.type !== "instance") continue;
		if (manifest.owners.some((owner) => owner.id === found.owner.id && owner.addresses.length > 0)) return manifest;
	}
	return found.manifest;
}

/** The addresses of a principal in the directory of a snapshot: the primary first. */
async function addressesOf(repo: Repo, manifest: Manifest, principalId: string): Promise<string[]> {
	const directory = manifest.objects.find((object) => object.kind === "directory");
	if (!directory) throw new Refusal(`The snapshot ${manifest.snapshot_id} has no directory.`);
	const found: { address: string; primary: boolean }[] = [];
	for await (const record of repo.readJsonLinesStream<BackupRecord>(directory.file, directory.sha256)) {
		if (record.t !== "rows" || record.table !== "addresses") continue;
		const columns = record.columns as string[];
		const [address, principal, primary] = ["address", "principal_id", "is_primary"].map((name) =>
			columns.indexOf(name),
		);
		for (const row of record.rows as unknown[][]) {
			if (row[principal as number] === principalId) {
				found.push({ address: String(row[address as number]), primary: row[primary as number] === 1 });
			}
		}
	}
	const primary = found.filter((entry) => entry.primary);
	if (primary.length !== 1) {
		throw new Refusal(
			`The directory of the snapshot ${manifest.snapshot_id} has no primary address of ${principalId}.`,
		);
	}
	return [primary[0]?.address as string, ...found.filter((entry) => !entry.primary).map((entry) => entry.address)];
}

/** The people and agents of the instance that are not deleted, with their addresses now. */
async function liveOwners(api: ReturnType<typeof instanceApiOf>): Promise<Owner[]> {
	const found = new Map<string, Owner>();
	let cursor: string | undefined;
	do {
		const page = await api.listObjects(cursor ? { cursor } : {});
		for (const owner of page.owners) if (!owner.deleted) found.set(owner.id, owner);
		cursor = page.next_cursor ?? undefined;
	} while (cursor);
	return [...found.values()];
}

/** The principal as the instance has it now, or null when it is not in the directory. */
/** The refusal for a deleted person or agent whose data the erase layer erased: only a rebuild brings it back. */
export function erasedRefusal(owner: { name: string; id: string }): Refusal {
	return new Refusal(
		`The data of ${owner.name} (${owner.id}) was erased. An undelete cannot bring it back. Only a rebuild of the instance from a backup brings it back (restore --instance).`,
	);
}

export async function liveOwner(api: ReturnType<typeof instanceApiOf>, principalId: string): Promise<Owner | null> {
	try {
		return (await api.listObjects({ principal_id: principalId })).owners[0] ?? null;
	} catch (error) {
		if (error instanceof ApiRefusal && error.code === "not_found") return null;
		throw error;
	}
}

export async function undelete(ctx: Context, flags: BackupFlags): Promise<void> {
	if (flags.user === undefined) {
		throw new Refusal("undelete needs --user <address>: the person or agent to bring back.");
	}
	if (flags.address !== undefined && flags.address.trim() === "") {
		throw new Refusal(
			"--address needs an address: the primary address to give in place of the primary of the snapshot.",
		);
	}
	if (flags.only !== undefined || flags.instance || flags.safetyBackup === false) {
		throw new Refusal("--only, --instance and --no-safety-backup are for restore, not for undelete.");
	}
	const api = instanceApiOf(ctx, flags);
	const repo = await openExisting(ctx, flags);
	const wanted = flags.user.trim().toLowerCase();
	// The newest person or agent with the address who is deleted now. A live one can be a new account with the address.
	let chosen: Candidate | null = null;
	const live: Candidate[] = [];
	const missing: Candidate[] = [];
	for await (const candidate of candidatesOf(repo, flags.snapshot, wanted)) {
		const state = await liveOwner(api, candidate.owner.id);
		if (state === null) missing.push(candidate);
		else if (state.deleted) {
			if (state.erased) throw erasedRefusal(state);
			chosen = candidate;
			break;
		} else live.push(candidate);
	}
	if (chosen === null) {
		const first = live[0];
		if (first === undefined) {
			const gone = missing[0]?.owner;
			throw new Refusal(
				`${gone?.name} (${gone?.id}) is not in the directory of the instance. To bring back a lost instance, use restore --instance.`,
			);
		}
		say(ctx, `${first.owner.name} (${first.owner.id}) has ${flags.user}, and is not deleted. Nothing changed.`);
		if (flags.snapshot !== undefined) {
			say(ctx, "To look for a deleted owner of the address in each snapshot, give no --snapshot.");
		}
		return;
	}
	const { owner } = chosen;
	// Without --snapshot, the addresses come from the last state before the delete.
	const manifest = flags.snapshot === undefined ? await newestWithAddresses(repo, chosen) : chosen.manifest;
	const [snapshotPrimary, ...snapshotAliases] = await addressesOf(repo, manifest, owner.id);
	// --address and --aliases replace the addresses of the snapshot. The instance checks each address.
	const primary = flags.address?.trim() ?? (snapshotPrimary as string);
	const aliases =
		flags.aliases === undefined
			? // A new primary that was an alias of the snapshot is not sent twice.
				snapshotAliases.filter((alias) => alias.toLowerCase() !== primary.toLowerCase())
			: flags.aliases
					.split(",")
					.map((alias) => alias.trim())
					.filter((alias) => alias !== "");
	const planned = [primary, ...aliases].map((address) => address.toLowerCase());
	if (new Set(planned).size !== planned.length) {
		throw new Refusal(
			`Each address must be different: ${[primary, ...aliases].join(", ")}. Give the primary address only once, and each alias once.`,
		);
	}
	// The instance refuses an address that a different mailbox has, and nothing changes. Stop before the confirm for
	// a person or agent of the instance that has one of the addresses now. The backup token cannot read the
	// directory, so a team mailbox with the address gets the refusal of the instance.
	for (const now of await liveOwners(api)) {
		if (now.id === owner.id) continue;
		const taken = now.addresses.filter((address) => planned.includes(address.toLowerCase()));
		if (taken.length > 0) {
			throw new Refusal(
				`${now.name} (${now.id}) has ${taken.join(", ")} now, and is not deleted. Free the address first: remove the alias, or give ${now.name} a different primary address. Or give different addresses with --address and --aliases. Then run undelete again.`,
			);
		}
	}
	const replaced = flags.address !== undefined || flags.aliases !== undefined;
	say(
		ctx,
		replaced
			? `Bring back ${owner.name} (${owner.id}) from the snapshot ${manifest.snapshot_id} (${manifest.finished_at}), with these addresses:`
			: `Bring back ${owner.name} (${owner.id}) with the addresses of the snapshot ${manifest.snapshot_id} (${manifest.finished_at}):`,
	);
	say(ctx, `  ${primary} (primary)${aliases.map((alias) => `, ${alias}`).join("")}`);
	const left = [snapshotPrimary as string, ...snapshotAliases].filter(
		(address) => !planned.includes(address.toLowerCase()),
	);
	if (left.length > 0) say(ctx, `These addresses of the snapshot do not come back: ${left.join(", ")}`);
	say(ctx, "Their mail, drive and calendar were not erased: they come back as they were at the delete.");
	say(ctx, "They come back archived: they cannot sign in, and mail to their addresses arrives.");
	say(
		ctx,
		"These do not come back: the password and two-step verification, the API tokens and OAuth connections, the team mailbox memberships, the mailbox delegations and the webhooks.",
	);
	say(
		ctx,
		"These come back by themselves: the role, the shared drives, the items shared with them, and each Chat room that the delete did not leave.",
	);
	if (!flags.yes && !ctx.prompt.interactive)
		throw new Refusal("An undelete changes the directory. Without a terminal, give --yes.");
	if (!flags.yes && !(await ctx.prompt.confirm("Bring them back now?", false))) throw new Refusal("Nothing changed.");

	const result = await api.undeletePrincipal({
		principal_id: owner.id,
		primary_address: primary,
		aliases,
	});
	if (!result.undeleted) {
		say(ctx, `${owner.name} was not deleted any more. Nothing changed.`);
		return;
	}
	say(ctx, `Brought back ${owner.name} (${owner.id}). They are archived. Next steps, in Admin › Members:`);
	say(ctx, "  1. Restore the member, so that they can sign in again (directory.restore_principal).");
	say(
		ctx,
		owner.kind === "human"
			? "  2. Give them a sign-in: an invite link (directory.create_invite), or a new password."
			: "  2. Give it a new API token. Only an agent that is not a service account can also connect through OAuth.",
	);
	say(ctx, "  3. Add them again to their team mailboxes and mailbox delegations.");
	say(
		ctx,
		`To roll their mail, drive and calendar back to the snapshot, run: asterra restore --user ${snapshotPrimary} --snapshot ${manifest.snapshot_id}`,
	);
}

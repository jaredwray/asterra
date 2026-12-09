// `asterra restore --instance`: rebuilds a lost instance from a snapshot. The operator installs the same release on
// a new Cloudflare account, sets SETUP_TOKEN and the old ENCRYPTION_KEY, and does not run setup. The CLI puts back
// the directory and each object with the setup token, and commits the directory last: that commit makes the
// instance live. A cut run can start again: the instance skips each object that it has from the same file.
import type { BackupRecord, DdlItem, Kind, SetupApi } from "../backup/api.ts";
import type { BlobEntry, Manifest, ManifestObject, Repo } from "../backup/repo.ts";
import { type Context, say } from "../context.ts";
import { ApiRefusal, Refusal } from "../errors.ts";
import { type BackupFlags, openExisting, setupApiOf } from "./backup.ts";
import { batches, presentBlobs, uploadBlob } from "./restore.ts";

/** The order of the objects: a document needs its restored drive, which names it. The directory is last. */
const ORDER: readonly Kind[] = ["mailbox", "drive", "calendar", "principal", "chat_room", "document"];

function sameSet(a: readonly string[], b: readonly string[]): boolean {
	return [...a].sort().join("\n") === [...b].sort().join("\n");
}

/** The checks before a rebuild changes anything. Returns true when the instance has this snapshot already. */
function checkInstance(
	ctx: Context,
	status: Awaited<ReturnType<SetupApi["status"]>>,
	manifest: Manifest,
	flags: BackupFlags,
): boolean {
	// The mark of a commit counts only with the accounts that it made live.
	if (status.rebuild?.state === "committed" && status.directory === "has_accounts") {
		if (status.rebuild.snapshot_id === manifest.snapshot_id) return true;
		throw new Refusal(
			`The instance is rebuilt from a different snapshot (${status.rebuild.snapshot_id}). A rebuild works only on a new, empty instance.`,
		);
	}
	if (status.directory !== "empty") {
		throw new Refusal("The instance has accounts. A rebuild works only on a new instance where setup did not run.");
	}
	// The objects of a different snapshot keep their data and their hold, and the new rebuild would not replace them.
	if (status.rebuild?.state === "staging" && status.rebuild.snapshot_id !== manifest.snapshot_id) {
		throw new Refusal(
			`A rebuild from the snapshot ${status.rebuild.snapshot_id} started on this instance. Finish it with --snapshot ${status.rebuild.snapshot_id}, or rebuild into a new install.`,
		);
	}
	if (status.format_version !== manifest.format) {
		throw new Refusal(
			`The snapshot has backup format ${manifest.format}, and the instance has ${status.format_version}. Install the release of the snapshot.`,
		);
	}
	if (!sameSet(status.d1_migrations, manifest.instance.d1_migrations)) {
		throw new Refusal(
			"The snapshot and the instance have different D1 migrations. Install the release of the snapshot, rebuild, then upgrade.",
		);
	}
	if (status.encryption_key_id !== manifest.instance.encryption_key_id) {
		if (!flags.lostEncryptionKey) {
			throw new Refusal(
				"The ENCRYPTION_KEY of the instance is not the key of the snapshot. Set the old key with wrangler secret put ENCRYPTION_KEY. If the old key is lost, give --lost-encryption-key.",
			);
		}
		ctx.io.err(
			"asterra: warning: the old ENCRYPTION_KEY is lost. Two-step verification goes off for each person, and each sealed setting (AI keys, webhook keys, Meet secrets, Web Push keys) must be saved again in Admin.\n",
		);
	}
	return false;
}

export async function restoreInstance(ctx: Context, flags: BackupFlags): Promise<void> {
	const conflicts = [
		flags.user !== undefined ? "--user" : null,
		flags.teamMailbox !== undefined ? "--team-mailbox" : null,
		flags.sharedDrive !== undefined ? "--shared-drive" : null,
		flags.room !== undefined ? "--room" : null,
		flags.only !== undefined ? "--only" : null,
		flags.safetyBackup === false ? "--no-safety-backup" : null,
	].filter((flag) => flag !== null);
	if (conflicts.length > 0) throw new Refusal(`--instance does not go with ${conflicts.join(", ")}.`);
	const api = setupApiOf(ctx, flags);
	const repo = await openExisting(ctx, flags);
	const snapshotId = await repo.pickSnapshot(flags.snapshot, { instanceOnly: true });
	const manifest = await repo.readManifest(snapshotId);
	if (manifest.scope.type !== "instance") {
		throw new Refusal(
			`The snapshot ${snapshotId} has the data of ${manifest.scope.type === "user" ? "one person" : "one object"}. A rebuild needs a snapshot of the instance.`,
		);
	}
	const directory = manifest.objects.find((object) => object.kind === "directory");
	if (!directory) throw new Refusal(`The snapshot ${snapshotId} has no directory.`);
	const status = await api.status();
	if (checkInstance(ctx, status, manifest, flags)) {
		say(ctx, `The instance ${api.origin} is already rebuilt from the snapshot ${snapshotId}. Nothing changed.`);
		return;
	}
	const objects = manifest.objects
		.filter((object) => object.kind !== "directory")
		.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
	const people = manifest.owners.filter((owner) => !owner.deleted).length;

	say(ctx, `Rebuild ${api.origin} from the snapshot ${snapshotId} (${manifest.finished_at}).`);
	say(ctx, `It puts back the directory (${people} people and agents) and ${objects.length} objects.`);
	say(ctx, "Each person signs in again with their password. The browser sessions of the old instance do not work.");
	say(ctx, "The API tokens and the OAuth grants of the snapshot work, but each token with backups.restore stops.");
	say(ctx, "The instance is live only after the last step. Until then, nobody can sign in.");
	for (const object of manifest.objects.filter((entry) => entry.consistent === false)) {
		ctx.io.err(
			`asterra: warning: the ${object.kind} ${object.id} changed during its backup, so some of its rows can be missing.\n`,
		);
	}
	if (!flags.yes && !ctx.prompt.interactive)
		throw new Refusal("A rebuild writes the whole instance. Without a terminal, give --yes.");
	if (!flags.yes && !(await ctx.prompt.confirm("Rebuild the instance now?", false)))
		throw new Refusal("Nothing changed.");

	const release = repo.lock(ctx.now());
	try {
		// Each file is checked before the rebuild changes anything, so a damaged backup changes nothing.
		for (const object of manifest.objects) await repo.checkFile(object.file, object.sha256);
		const index = await repo.readJsonLines<BlobEntry>(manifest.blob_index.file, manifest.blob_index.sha256);
		const prefixes = [...new Set(manifest.objects.flatMap((object) => object.blob_prefixes))];
		const present = await presentBlobs((input) => api.blobs(input), prefixes);
		// A blob of a cut run is there with its size. A blob with a different size goes up again.
		const missing = index.filter(
			(blob) => prefixes.some((prefix) => blob.key.startsWith(prefix)) && present.get(blob.key) !== blob.size,
		);
		for (const blob of missing) {
			const size = await repo.checkFile(blob.file, blob.sha256);
			if (size !== blob.size) throw new Refusal(`The backup file ${blob.file} does not have its size.`);
		}
		const upload = async (object: ManifestObject) => {
			const blobs = missing.filter((blob) => object.blob_prefixes.some((prefix) => blob.key.startsWith(prefix)));
			for (const blob of blobs) {
				await uploadBlob(
					(input) => api.putBlob(input),
					async (key, size) => (await presentBlobs((input) => api.blobs(input), [key])).get(key) === size,
					repo,
					blob,
				);
			}
			return blobs.length;
		};

		// The directory goes first, so a snapshot that the instance cannot take stops the rebuild before any change.
		const directoryId = await stageObject(api, repo, manifest, directory);
		if (directoryId === null) throw new Refusal("The instance did not start the rebuild of the directory.");
		let restored = 0;
		let skipped = 0;
		let uploaded = 0;
		for (const object of objects) {
			let restoreId: string | null;
			try {
				restoreId = await stageObject(api, repo, manifest, object);
			} catch (error) {
				// A doc that the restored drive does not hold (it moved after the copy of the drive) stays out.
				if (object.kind === "document" && error instanceof ApiRefusal && error.code === "not_found") {
					say(ctx, `Skipped the doc or sheet ${object.id}: its restored drive does not hold it.`);
					continue;
				}
				throw error;
			}
			if (restoreId === null) {
				skipped += 1;
				continue;
			}
			// The blobs go up after a good start, so a refused object leaves no blob, and before the commit, so no
			// restored row points to a blob that the instance does not have.
			uploaded += await upload(object);
			repo.requireLock();
			const commit = await api.commit(restoreId, { kind: object.kind, id: object.id, ...driveOf(object) });
			restored += 1;
			if (commit.orphan_rows > 0) {
				ctx.io.err(
					`asterra: warning: the ${object.kind} ${object.id} had ${commit.orphan_rows} rows that point to rows that the snapshot does not have. The rebuild dropped them.\n`,
				);
			}
		}
		uploaded += await upload(directory);
		repo.requireLock();
		const lost = status.encryption_key_id !== manifest.instance.encryption_key_id;
		const commit = await api.commit(directoryId, {
			kind: "directory",
			id: "directory",
			encryption_key_id: manifest.instance.encryption_key_id,
			...(lost ? { lost_sealed_secrets: true } : {}),
		});
		if (commit.orphan_rows > 0) {
			ctx.io.err(
				`asterra: warning: the directory had ${commit.orphan_rows} rows that point to rows that the snapshot does not have. The rebuild dropped them.\n`,
			);
		}
		say(
			ctx,
			`Rebuilt ${api.origin} from the snapshot ${snapshotId}: ${restored} objects (${skipped} from an earlier run), ${uploaded} blobs and the directory.`,
		);
		if (commit.revoked_tokens > 0) say(ctx, `Revoked ${commit.revoked_tokens} API tokens with backups.restore.`);
		if (commit.cleared_two_step > 0)
			say(ctx, `Turned off two-step verification for ${commit.cleared_two_step} people.`);
		say(ctx, "The instance is live. Delete the SETUP_TOKEN Worker secret, then point the mail DNS records to it.");
	} finally {
		release();
	}
}

function driveOf(object: ManifestObject): { drive_id?: string } {
	return object.kind === "document" && object.parent?.startsWith("drive:")
		? { drive_id: object.parent.slice("drive:".length) }
		: {};
}

/** Starts one object and sends its rows. Returns the restore id, or null when the instance has it from this file. */
async function stageObject(
	api: SetupApi,
	repo: Repo,
	manifest: Manifest,
	object: ManifestObject,
): Promise<string | null> {
	const records = repo.readJsonLinesStream<BackupRecord>(object.file, object.sha256);
	const header = (await records.next()).value as (BackupRecord & { schema_version?: number }) | undefined;
	const ddl = (await records.next()).value as (BackupRecord & { items?: DdlItem[] }) | undefined;
	if (header?.t !== "header" || ddl?.t !== "ddl" || !Array.isArray(ddl.items)) {
		await records.return(undefined);
		throw new Refusal(`The backup file ${object.file} is not an export of an object.`);
	}
	const target = { kind: object.kind, id: object.id };
	let begun: Awaited<ReturnType<SetupApi["begin"]>>;
	try {
		repo.requireLock();
		begun = await api.begin({
			...target,
			snapshot_id: manifest.snapshot_id,
			source: `${manifest.snapshot_id}:${object.sha256}`,
			schema_version: header.schema_version ?? 0,
			ddl: ddl.items,
			...driveOf(object),
			...(object.kind === "directory" ? { d1_migrations: manifest.instance.d1_migrations } : {}),
		});
	} catch (error) {
		await records.return(undefined);
		throw error;
	}
	if (begun.already_restored) {
		await records.return(undefined);
		return null;
	}
	let seq = 0;
	for await (const batch of batches(records)) {
		seq += 1;
		repo.requireLock();
		await api.rows(begun.restore_id, { ...target, seq, records: batch });
	}
	return begun.restore_id;
}

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type BackupFlags, backup } from "./commands/backup.ts";
import { install } from "./commands/install.ts";
import { rollback, secrets, status } from "./commands/manage.ts";
import { restoreInstance } from "./commands/rebuild.ts";
import { restore } from "./commands/restore.ts";
import { runSmoke } from "./commands/smoke.ts";
import { undelete } from "./commands/undelete.ts";
import { upgrade } from "./commands/upgrade.ts";
import type { Context, Output } from "./context.ts";
import { Refusal } from "./errors.ts";
import { type Deps, defaultDeps, type Flags } from "./session.ts";

export type { Output };

// The path is the same from src/ in the repository and from dist/ in the published package.
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

/** The version of the CLI. A release has the same version as the Asterra bundle in it. */
export const VERSION = manifest.version;

export const USAGE = `Usage: asterra <command> [options]

Install, upgrade and back up Asterra in your own Cloudflare account.

Commands:
  install                      Make a new instance: deploy, migrations, secrets, setup.
  upgrade                      Upgrade an instance to the release of this CLI.
  status                       Show the version, the migrations and the secrets of an instance.
  rollback                     Send the traffic of an instance back to the release before.
  secrets setup-token          Make a new SETUP_TOKEN (setup, or a directory reset).
  secrets clear-setup-token    Delete SETUP_TOKEN.
  smoke <url>                  Run the smoke check against a host.
  backup                       Copy all the data of an instance to a backup repository.
  backup list                  Show the snapshots of a backup repository.
  backup verify                Check each file of a snapshot (the newest, or --snapshot).
  backup prune --keep <n>      Keep the newest n instance snapshots, and remove the older snapshots.
  restore --user <address>     Put the mail, drive and calendar of one person back.
  restore --team-mailbox <a>   Put the mail of one team mailbox back.
  restore --shared-drive <n>   Put one shared drive back: its files, docs, sheets and members.
  restore --room <name>        Put one Chat room back: its messages, settings and members.
  restore --instance           Rebuild a lost instance into a new install where setup did not run.
  undelete --user <address>    Bring back a deleted person or agent, with the addresses of a snapshot.

Options:
  --name <name>          The instance (resources asterra-<name>-*).
  --hostname <host>      The host of the instance, for example work.example.com. upgrade
                         reads it from the instance.
  --change-hostname      upgrade: move the instance to a --hostname that is not its host,
                         or add an --alias-hostname that the instance does not have.
  --alias-hostname <host>
                         upgrade: a second host that redirects to the host. Give it again
                         for each alias host. The earlier host and the stored alias hosts
                         always stay alias hosts.
  --replace-dns          install: use a host that has DNS records. The deploy replaces them.
  --account-id <id>      The Cloudflare account (id or name).
  --yes                  Ask nothing. Give each answer with a flag.
  --secrets-out <file>   Write new secrets to this new file, not to the terminal.
                         Necessary with --yes for install and secrets setup-token.
  --owner-name <name>    install: create the owner in the terminal, with this name.
  --owner-address <a>    install: the address of the owner. Its domain is the first mail domain.
                         The password comes from ASTERRA_OWNER_PASSWORD, or the CLI asks.
  --no-rollback          upgrade: keep the new version when the smoke check fails.
  --device               Sign in with a code on a different device (for SSH).
  --prefix <prefix>      The resource prefix of an instance from before the CLI (soldock).
                         Give it with --worker-name, and without --name.
  --worker-name <name>   The Worker name of that instance.
  --bundle <dir>         A different release bundle (for development).

Backup options (backup and restore need no Cloudflare login):
  --repo <dir>           The backup repository (or ASTERRA_BACKUP_REPO). backup makes it.
  --url <origin>         The instance, for example https://work.example.com (or ASTERRA_URL).
  --keep <n>             backup: after the backup, keep only the newest n instance snapshots.
  --user <address>       restore: the person or agent to restore. backup: back up only them.
                         undelete: the person or agent to bring back.
  --snapshot <id>        restore: not the newest instance snapshot. verify: not the newest snapshot.
                         undelete: take the person and their addresses from this snapshot only.
  --address <address>    undelete: the primary address to give in place of the primary of the snapshot.
  --aliases <list>       undelete: the aliases to give in place of the aliases of the snapshot, with
                         commas between them. --aliases "" gives no aliases.
  --team-mailbox <a>     restore: the team mailbox, by its address or its id.
  --shared-drive <name>  restore: the shared drive, by its name or its id.
  --room <name>          restore: the room, by its name or its id (a direct message only by its id).
  --only <list>          restore: only mail, drive or calendar, with commas between them, for
                         example --only mail. drive also restores the docs and sheets of the drive.
  --passphrase-file <f>  The passphrase of an encrypted repository (or ASTERRA_BACKUP_PASSPHRASE).
                         A new repository with a passphrase is encrypted.
  --no-safety-backup     restore: do not back up the person or the object before the restore.
  --instance             restore: rebuild the whole instance from an instance snapshot.
  --lost-encryption-key  restore --instance: the old ENCRYPTION_KEY is lost. Two-step
                         verification goes off, and sealed settings must be saved again.
  -h, --help             Show this help.
  -v, --version          Show the version.

In CI, set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID, and use --yes.
For backup and restore, set ASTERRA_TOKEN to an API token of the owner with the scope
backups.read (and backups.restore for a restore or an undelete). For restore --instance, set
ASTERRA_SETUP_TOKEN to the SETUP_TOKEN Worker secret of the new instance.
`;

const OPTIONS = {
	help: { type: "boolean", short: "h" },
	version: { type: "boolean", short: "v" },
	yes: { type: "boolean", short: "y" },
	name: { type: "string" },
	hostname: { type: "string" },
	"change-hostname": { type: "boolean" },
	"alias-hostname": { type: "string", multiple: true },
	"replace-dns": { type: "boolean" },
	"account-id": { type: "string" },
	"secrets-out": { type: "string" },
	"owner-name": { type: "string" },
	"owner-address": { type: "string" },
	"no-rollback": { type: "boolean" },
	device: { type: "boolean" },
	"worker-name": { type: "string" },
	prefix: { type: "string" },
	bundle: { type: "string" },
	repo: { type: "string" },
	url: { type: "string" },
	keep: { type: "string" },
	user: { type: "string" },
	snapshot: { type: "string" },
	"passphrase-file": { type: "string" },
	"no-safety-backup": { type: "boolean" },
	only: { type: "string" },
	"team-mailbox": { type: "string" },
	"shared-drive": { type: "string" },
	room: { type: "string" },
	address: { type: "string" },
	aliases: { type: "string" },
	instance: { type: "boolean" },
	"lost-encryption-key": { type: "boolean" },
} as const;

/** Parses the arguments after the program name. */
export function parse(argv: readonly string[]) {
	const { values, positionals } = parseArgs({
		args: [...argv],
		options: OPTIONS,
		allowPositionals: true,
		strict: true,
	});
	let keep: number | undefined;
	if (values.keep !== undefined) {
		keep = Number(values.keep);
		if (!Number.isInteger(keep) || keep < 1) throw new Error("--keep needs a whole number of at least 1");
	}
	const flags: BackupFlags = {
		yes: values.yes === true,
		rollback: values["no-rollback"] !== true,
		accountId: values["account-id"],
		name: values.name,
		hostname: values.hostname,
		changeHostname: values["change-hostname"],
		aliasHostnames: values["alias-hostname"],
		replaceDns: values["replace-dns"],
		workerName: values["worker-name"],
		prefix: values.prefix,
		bundle: values.bundle,
		device: values.device,
		secretsOut: values["secrets-out"],
		ownerName: values["owner-name"],
		ownerAddress: values["owner-address"],
		repo: values.repo,
		url: values.url,
		keep,
		user: values.user,
		snapshot: values.snapshot,
		passphraseFile: values["passphrase-file"],
		safetyBackup: values["no-safety-backup"] !== true,
		only: values.only,
		teamMailbox: values["team-mailbox"],
		sharedDrive: values["shared-drive"],
		room: values.room,
		address: values.address,
		aliases: values.aliases,
		instance: values.instance === true,
		lostEncryptionKey: values["lost-encryption-key"] === true,
	};
	return { flags, help: values.help === true, version: values.version === true, positionals };
}

/**
 * Runs the CLI. Returns the exit code: 0 for success, 1 for a failed command, 2 for a usage error.
 * `context` makes the context of a command after the parse (bin.ts asks on a terminal unless --yes).
 */
export async function run(
	argv: readonly string[],
	io: Output,
	context: (flags: Flags) => Context = () => {
		throw new Error("no context");
	},
	deps: Deps = defaultDeps,
): Promise<number> {
	let parsed: ReturnType<typeof parse>;
	try {
		parsed = parse(argv);
	} catch (error) {
		io.err(`asterra: ${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
		return 2;
	}
	const { flags, positionals } = parsed;
	if (parsed.version) {
		io.out(`${VERSION}\n`);
		return 0;
	}
	const [command, ...rest] = positionals;
	if (parsed.help || command === undefined) {
		io.out(USAGE);
		return 0;
	}
	const usage = (message: string) => {
		io.err(`asterra: ${message}\n\n${USAGE}`);
		return 2;
	};
	const commands: Record<string, (ctx: Context) => Promise<unknown>> = {
		install: (ctx) => install(ctx, flags, deps),
		upgrade: (ctx) => upgrade(ctx, flags, deps),
		status: (ctx) => status(ctx, flags, deps),
		rollback: (ctx) => rollback(ctx, flags, deps),
		secrets: (ctx) => secrets(ctx, flags, deps, rest[0]),
		backup: (ctx) => backup(ctx, flags, rest[0], VERSION),
		restore: (ctx) => (flags.instance ? restoreInstance(ctx, flags) : restore(ctx, flags, VERSION)),
		undelete: (ctx) => undelete(ctx, flags),
	};
	if (command !== "undelete" && (flags.address !== undefined || flags.aliases !== undefined)) {
		return usage("--address and --aliases are for undelete only.");
	}
	if (
		command !== "restore" &&
		(flags.teamMailbox !== undefined || flags.sharedDrive !== undefined || flags.room !== undefined)
	) {
		return usage("--team-mailbox, --shared-drive and --room are for restore only.");
	}
	if (command === "smoke") {
		if (rest.length !== 1) return usage("smoke needs one URL.");
		const url = rest[0] ?? "";
		if (!/^https?:\/\//.test(url)) return usage("smoke needs a URL with http:// or https://.");
		return (await runSmoke(context(flags), url)) ? 0 : 1;
	}
	const action = commands[command];
	if (!action) return usage(`unknown command "${command}"`);
	try {
		await action(context(flags));
		return 0;
	} catch (error) {
		if (error instanceof Refusal) {
			io.err(`asterra: ${error.message}\n`);
			return 1;
		}
		throw error;
	}
}

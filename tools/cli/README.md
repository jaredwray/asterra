<p align="center">
  <a href="https://asterra.org"><img src="https://asterra.org/logo.png" alt="Asterra" width="128" height="128"></a>
</p>

# `asterra` (operator CLI)

> Status: **released** on npm as [`asterra`](https://www.npmjs.com/package/asterra). The release workflow
> stages each version, and the maintainer approves it.

`asterra` installs [Asterra](https://asterra.org) into your own Cloudflare account,
upgrades it, and backs it up. Asterra is an open-source workspace (Mail, Chat, Drive, Docs) that runs only on Cloudflare.

```sh
npx asterra install
npx asterra upgrade
```

The CLI runs on the computer of the operator. It uses wrangler and the Cloudflare login of the operator.
No service of the project receives a credential. The
[self-hosting guide](https://github.com/jaredwray/asterra/blob/main/docs/self-hosting.md) has the steps.

## Contents

- [Commands](#commands)
  - [Instance commands](#instance-commands)
  - [Backup commands](#backup-commands)
- [Options](#options)
  - [General options](#general-options)
  - [Instance options](#instance-options)
  - [Backup options](#backup-options)
- [Environment variables](#environment-variables)
- [CI and exit codes](#ci-and-exit-codes)
- [Backups](#backups)
  - [The backup repository](#the-backup-repository)
  - [Encryption](#encryption)
  - [Limits](#limits)
- [Good to know](#good-to-know)
- [Development](#development)
- [Data inventory](#data-inventory)

## Commands

`asterra --help` shows the commands and the options. `asterra --version` shows the version.

### Instance commands

| Command | What it does |
| --- | --- |
| `install` | Makes a new instance: deploy, D1 migrations, `SETUP_TOKEN` and `ENCRYPTION_KEY`, smoke check, first-run setup (browser or terminal), then it deletes `SETUP_TOKEN` |
| `upgrade` | Finds the instance and its host, shows the release notes, checks the schema, applies the migrations, deploys, smoke check, and rolls back when the check fails |
| `status` | Shows the running release, the host and its alias hosts, the migrations, the upgrade of this release, and the secret names |
| `rollback` | Sends the traffic back to the newest version of the release before the running release. It shows the secrets that change. The migrations stay |
| `secrets setup-token` | Makes a new `SETUP_TOKEN` |
| `secrets clear-setup-token` | Deletes `SETUP_TOKEN` |
| `smoke <url>` | Runs the smoke check against a host |

### Backup commands

These commands need no Cloudflare login. See [Backups](#backups).

| Command | What it does |
| --- | --- |
| `backup` | Copies all the data of an instance into a backup repository, as a new snapshot |
| `backup list` | Shows the snapshots of a repository |
| `backup verify` | Reads each file of a snapshot (the newest, or `--snapshot`) and checks its SHA-256 |
| `backup prune --keep <n>` | Keeps the newest n instance snapshots, and removes the older snapshots and the blobs that no snapshot uses |
| `restore --user <address>` | Puts the mail, the drive (with its docs and sheets) and the calendar of one person or agent back from a snapshot |
| `restore --team-mailbox <address>` | Puts the mail of one team mailbox back from a snapshot. Its members stay as they are now |
| `restore --shared-drive <name>` | Puts one shared drive (with its docs, sheets and members) back from a snapshot |
| `restore --room <name>` | Puts one Chat room (with its messages, settings and members) back from a snapshot, and ends its call |
| `restore --instance` | Rebuilds a lost instance from an instance snapshot, into a new install where setup did not run |
| `undelete --user <address>` | Brings back a deleted person or agent, with their addresses at the delete (the newest instance snapshot in which they have addresses). If a new account has the address, the CLI looks in older snapshots for the deleted owner, and stops before any change while a person or agent that is not deleted has the address. The instance refuses an address that a team mailbox has. `--address` and `--aliases` give different addresses |

## Options

### General options

| Option | Use |
| --- | --- |
| `-y`, `--yes` | Ask nothing. Each answer then comes from a flag |
| `-h`, `--help` | Show the help |
| `-v`, `--version` | Show the version |

### Instance options

| Option | Use |
| --- | --- |
| `--name <name>` | The instance. Its resources are `asterra-<name>-*` |
| `--hostname <host>` | The host of the instance. `upgrade` reads it from the instance, so `upgrade` needs it only for an instance that has no stored host |
| `--change-hostname` | `upgrade`: permit a `--hostname` that is not the host of the instance, or an `--alias-hostname` that the instance does not have. The deploy takes the new host from the Worker that has it |
| `--alias-hostname <host>` | `upgrade`: a second host that redirects to the host. Give it again for each alias host. The earlier host and the stored alias hosts always stay alias hosts |
| `--replace-dns` | `install`: permit a host that has DNS records. The deploy replaces them |
| `--account-id <id>` | The Cloudflare account (id or name) |
| `--device` | Sign in with a code on a different device |
| `--secrets-out <file>` | Write new secrets to this new file (mode 0600), not to the terminal. The CLI makes the file before it changes anything. `install` and `secrets setup-token` need it with `--yes` |
| `--owner-name`, `--owner-address` | `install`: create the owner in the terminal. The password comes from `ASTERRA_OWNER_PASSWORD`, or the CLI asks. Setup creates no API token: the owner signs in at the host and creates tokens in Settings |
| `--no-rollback` | `upgrade`: keep the new version when the smoke check fails |
| `--prefix`, `--worker-name` | An instance from before the CLI (prefix `soldock`). Give the two together, and not with `--name` |
| `--bundle <dir>` | A different release bundle |

### Backup options

| Option | Use |
| --- | --- |
| `--repo <dir>` | `backup`, `restore`, `undelete`: the backup repository (or `ASTERRA_BACKUP_REPO`). `backup` makes it when the folder is new or empty |
| `--url <origin>` | `backup`, `restore`, `undelete`: the instance, for example `https://work.example.com` (or `ASTERRA_URL`) |
| `--passphrase-file <file>` | The passphrase of an encrypted repository (or `ASTERRA_BACKUP_PASSPHRASE`) |
| `--keep <n>` | `backup`: after the backup, prune to the newest n instance snapshots. `backup prune` needs it |
| `--snapshot <id>` | `restore`: a snapshot that is not the newest instance snapshot, for example a safety snapshot. `backup verify`: a snapshot that is not the newest. `undelete`: take the person and their addresses from this snapshot only |
| `--user <address>` | `restore`: the person or agent to restore. `backup`: back up only that person or agent. `undelete`: the person or agent to bring back |
| `--team-mailbox <a>` | `restore`: the team mailbox to restore, by its address or its id |
| `--shared-drive <name>` | `restore`: the shared drive to restore, by its name or its id |
| `--room <name>` | `restore`: the room to restore, by its name or its id. A direct message has no name: give its id |
| `--only <list>` | `restore`: restore only `mail`, `drive` or `calendar`, with commas between them. `drive` also restores the docs and sheets of the drive |
| `--no-safety-backup` | `restore`: do not write a safety snapshot of the person or the object before the restore |
| `--instance` | `restore`: rebuild the whole instance from an instance snapshot. Not with `--user`, `--team-mailbox`, `--shared-drive`, `--room`, `--only` or `--no-safety-backup` |
| `--lost-encryption-key` | `restore --instance`: the old `ENCRYPTION_KEY` is lost. The rebuild turns off two-step verification, and each sealed secret must be saved again |
| `--address <address>` | `undelete`: the primary address in place of the primary of the snapshot. The old primary does not come back, unless `--aliases` gives it |
| `--aliases <list>` | `undelete`: the aliases in place of the aliases of the snapshot, with commas between them. `--aliases ""` gives no aliases |

## Environment variables

If you give an option and its variable, the CLI uses the option.

| Variable | Use |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | The Cloudflare API token, in place of the wrangler login |
| `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account. The option is `--account-id` |
| `ASTERRA_OWNER_PASSWORD` | `install`: the password of the owner (12 characters or more). It has no option |
| `ASTERRA_TOKEN` | `backup`, `restore`, `undelete`: an API token of the owner. It has no option |
| `ASTERRA_SETUP_TOKEN` | `restore --instance`: the `SETUP_TOKEN` of the new instance. It has no option |
| `ASTERRA_URL` | The origin of the instance. The option is `--url` |
| `ASTERRA_BACKUP_REPO` | The backup repository. The option is `--repo` |
| `ASTERRA_BACKUP_PASSPHRASE` | The passphrase of the repository. The option is `--passphrase-file` |
| `ASTERRA_CACHE_DIR` | The [cache folder](#data-inventory) of the CLI |

## CI and exit codes

In CI, set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, and use `--yes`. With a token and an account
id (32 hex characters), the CLI does not call `wrangler whoami`, so the token needs no permission to read
its user.

In GitHub Actions, `install` and `upgrade` write these values to `GITHUB_OUTPUT`:

- `url`
- `version`
- `result`: `passed`, `rolled_back` or `failed`

| Exit code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | A failed command |
| 2 | A usage error |

## Backups

`backup` and `restore` need no Cloudflare login and no wrangler. They use the API of the instance with an API
token of the owner in `ASTERRA_TOKEN` (never in a flag). `backup` needs the scope `backups.read`. `restore` also
needs `backups.restore`, and so does `undelete`. The [self-hosting guide](../../docs/self-hosting.md#backups) tells how to make the
token and how to schedule a backup with cron or GitHub Actions. The
[archive README](../../apps/dock/src/archive/README.md) tells what the instance exports and how a restore
replaces an object.

`undelete` brings back a deleted person or agent. The delete did not erase their data, so it comes back as it
was at the delete, and a `restore --user` after it only rolls the data back to a snapshot. `restore --user` refuses
a deleted person or agent before it changes anything, and names `undelete`. The
[self-hosting guide](../../docs/self-hosting.md#bring-back-a-deleted-person-or-agent) gives the steps and what
does not come back.

`restore --instance` uses no API token: a new instance has no account. It uses the `SETUP_TOKEN` Worker secret of
the new instance in `ASTERRA_SETUP_TOKEN`, and the routes `/auth/setup/rebuild/*`. The
[self-hosting guide](../../docs/self-hosting.md#rebuild-a-lost-instance) gives the steps.

### The backup repository

```text
<repo>/asterra-backup.json                              format, id and encryption (no secret)
<repo>/lock                                             while a command writes
<repo>/snapshots/<YYYYMMDDTHHMMSSZ>/manifest.json[.enc]  written last: a folder without it is not a snapshot
<repo>/snapshots/<id>/objects/<kind>/<id>.ndjson.gz[.enc]
<repo>/snapshots/<id>/blobs.ndjson.gz[.enc]              one line for each blob: key, size, etag, file, sha256
<repo>/blobs/<aa>/<sha256 of key and etag>[.enc]
```

- **Snapshots.** Each `backup` writes a new snapshot folder. The manifest goes last, so a cut run leaves no
  snapshot. The manifest has the SHA-256 of each file, and `verify` checks them. An object or a blob that
  somebody deletes between the list and the copy is not an error: the manifest lists it in `gone`.
- **Blobs.** A blob file has a name from its R2 key and its etag. A second backup copies only new and changed
  blobs, and the snapshots share the files. `prune` removes a blob file that no kept snapshot uses.
- **Scopes of a snapshot.** `instance` is a full backup. `user` comes from `backup --user`. `safety` is the
  snapshot that `restore` writes before it changes anything. The manifest of a safety snapshot of a team mailbox, a
  shared drive or a room has the scope `object`, with the kind and the id. `--keep` counts only instance snapshots. A user or
  safety snapshot stays while it is newer than the oldest kept instance snapshot. Without `--snapshot`, `restore`
  uses the newest instance snapshot, so a second try after a failed restore uses the same snapshot.
- **Lock.** Two runs cannot write to a repository at the same time. A later run takes over the
  lock of a run that stopped on the same computer, or a lock that nobody touched for 6 hours.
- **Files.** The CLI makes the folders with mode 0700 and the files with mode 0600.

[`DESIGN.md`](DESIGN.md#backup-repository) tells how the lock, the restore and the rebuild work.

### Encryption

A new repository is encrypted when a passphrase is set (`ASTERRA_BACKUP_PASSPHRASE` or `--passphrase-file`).
Without a passphrase, the repository is plain, and the backup that makes it writes a warning. The CLI refuses a passphrase
for a plain repository, and refuses an encrypted repository without its passphrase. You cannot change the
passphrase of a repository: start a new repository. Encrypt each repository that you copy to a different computer
or to cloud storage. A plain repository holds the mail and the files as plain data.

- The passphrase gives the key of the repository with scrypt (N = 32768, r = 8, p = 1, and a random salt).
  `asterra-backup.json` keeps the salt, the cost and an HMAC check value, so a wrong passphrase stops the run
  before it reads a file. It never keeps the key.
- Each file has its own key: HKDF-SHA-256 of the repository key, with a random salt of 16 bytes in the file.
- The cipher is AES-256-GCM, in segments of 64 KiB. The nonce of a segment is its number and a flag for the
  last segment, so a changed, cut or reordered file does not open.
- The CLI compresses the records with gzip before the encryption. It does not compress blobs.
- The names of the files hold only ids, times and hashes. The sizes of the files are not hidden.
- A lost passphrase cannot be recovered. Keep it apart from the repository.

### Limits

- The CLI streams each file. It keeps approximately one page of records (1 MiB) or one part of a blob (8 MiB)
  in memory, for each of the four blobs that it copies at the same time.
- A snapshot is not a point in time: the CLI reads the objects one after the other. Each object comes from one
  time. An object that changes during three tries of its export gets `consistent: false` in the manifest, and
  `backup` and `restore` warn about it. The D1 directory comes from one snapshot that the instance makes at the
  first page. A retried first page sends the same idempotency key, so it gets the same snapshot. A directory that
  gets no snapshot (too large, or two other exports run) is read live after three
  tries, and gets `consistent: false` and a warning.
- The backup holds the sealed values of the instance. They open only with the `ENCRYPTION_KEY` of the
  instance, so keep a copy of that key too. `restore` warns when the key of the instance is not the key of the
  snapshot.

## Good to know

- **Worker name.** The CLI never changes the Worker name of an instance. A new Worker name makes new, empty
  Durable Objects.
- **Alias hosts.** The CLI cannot remove an alias host yet.
- **Rollback.** A rollback does not revert a migration. The earlier Worker works on the new schema.
- **Windows.** On Windows, the CLI does not use the wrangler of `PATH`. It uses only the copy in its cache
  folder, and it offers to install that copy.

## Development

[`DESIGN.md`](DESIGN.md) has the design of the CLI, the source files and the development commands.

## Data inventory

- In Cloudflare, the CLI keeps nothing apart from the instance: the Worker, its resources and its
  secrets. The version tag of each deploy (`asterra-<version>`) tells the running release. The plain var
  `ASTERRA_HOSTNAME` of each deploy tells the host of the instance, and `ASTERRA_HOSTNAME_ALIASES` tells its
  alias hosts.
- The backup repositories are folders that the operator selects. The CLI keeps no other copy of a backup.
- On the computer of the operator, the CLI keeps the wrangler that it installs, in its cache folder
  (`$XDG_CACHE_HOME/asterra` or `~/.cache/asterra` on Linux, `~/Library/Caches/asterra` on macOS,
  `%LOCALAPPDATA%\asterra` on Windows). `ASTERRA_CACHE_DIR` gives a different folder.
  The wrangler login is the login of wrangler.

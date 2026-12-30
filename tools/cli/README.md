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
- [Design](#design)
  - [One package, one version](#one-package-one-version)
  - [Names](#names)
  - [Template](#template)
  - [Host](#host)
  - [Alias hosts](#alias-hosts)
  - [Failed deploy](#failed-deploy)
  - [wrangler](#wrangler)
  - [Windows](#windows)
  - [Account](#account)
  - [Releases and versions](#releases-and-versions)
  - [Upgrade check](#upgrade-check)
  - [Secrets](#secrets)
  - [Smoke check](#smoke-check)
  - [Questions](#questions)
- [Layout](#layout)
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
- **Lock.** A command that writes takes `<repo>/lock`, so two runs of cron cannot write at the same time. The
  lock holds the process id, the host and a unique id, and the run touches it each 10 minutes. On SIGINT and
  SIGTERM, a run removes its snapshot in progress and releases the lock. A later run takes over a stale lock: a
  lock of a run on the same host whose process is not there, or a lock that nobody touched for 6 hours. The
  takeover moves the stale lock aside with a rename, so two runs cannot both take it over.
- **A run that lost its lock.** A run touches and releases only the lock with its own id. Before each file that
  it puts into the repository, each removal, and each write to the instance during a restore, it reads the lock
  again. If a different run took over (for example, after this run was paused for hours), it stops there, and
  removes its own incomplete snapshot folder. A run
  can also pause between that check and the write. Thus the CLI never replaces a file of the repository: it puts
  each file at its name with a hard link, which fails when the name has a file. A blob file that exists stays, and
  the snapshot records the SHA-256 of that file. A file system without hard links (for example, exFAT or some
  network mounts) gets a check for the name and a rename. There, a short window between the check and the rename
  stays. In the worst case, one blob file of the snapshot of the other run gets a changed SHA-256, and `verify`
  reports it.
- **Blob versions.** Each part of a blob download names the etag of the list. When the blob changes during the
  download, the CLI reads the new version from the start, and the blob index keeps the etag and the size that it
  read.
- **Restore order.** `restore` checks the SHA-256 of each file that it needs before the safety snapshot. Then
  it restores each object: `restore_begin`, the upload of the missing blobs of that object, the rows, and
  `restore_commit`. The blobs of a doc go up after the restore of its drive. After each `restore_begin`, the CLI
  lists the blobs of that object again, because a live object can delete a blob after the first check. A room
  deletes no picture from its start to its commit.
- **Rebuild order.** `restore --instance` checks the instance (empty directory, the same format, the same D1
  migrations, the same `encryption_key_id`) and the SHA-256 of each file. It starts the directory and sends its
  rows first, so a snapshot that the instance refuses changes nothing. Then it restores the mailboxes, the drives,
  the calendars, the Chat states, the rooms and the documents. It uploads the blobs of each object after its start
  and before its commit. It uploads the blobs of
  the directory, and commits the directory last: that commit makes the instance live. Each object has the source
  `<snapshot id>:<SHA-256 of its file>`, so a second run skips each committed object.
- **Files.** The CLI makes the folders with mode 0700 and the files with mode 0600. It writes each file
  through a temporary name. It refuses a file name in a manifest that leaves the repository. The CLI makes no symbolic link. A read refuses a file that is a symbolic link, and a read, a write and a prune refuse a folder link that leaves the repository. Before a restore
  uploads a blob, it checks the SHA-256 and the size of each blob file. Of two first runs at the same time, one
  makes the repository and the other opens it. The CLI warns when the group or other users can open the folder of a plain
  repository, for example after a copy from a NAS.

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

## Design

### One package, one version

The npm package holds the CLI and a prebuilt release bundle, so the
version of the CLI is the version of Asterra that it installs. `npx asterra@<version>` selects a release.

### Names

An instance name gives the prefix `asterra-<name>` of each Cloudflare name, so one account
can hold more than one instance. The Durable Objects belong to the Worker. An instance from before the
CLI keeps the prefix `soldock`, because its data is in resources with those names. The CLI never
changes the Worker name of an instance: a new Worker name makes new, empty Durable Objects. `--name`
gives the Worker `asterra-<name>` and the same prefix. `--prefix` with `--worker-name` gives the
instance from before the CLI. The CLI refuses each other mix, so the flags cannot put the resources of
one instance on the Worker of a different instance. `install` refuses a name whose database or Worker
exists.

### Template

The release build makes `wrangler.template.json` from the top level of
`apps/dock/wrangler.jsonc`: each resource name becomes a suffix, and the paths point into the bundle. A
key that `config.ts` does not know stops the build. The CLI then writes the config of one instance into
a temporary folder: the names, the Worker name, the custom domains and the var `ASTERRA_HOSTNAME`, never
an account.

### Host

The deploy attaches the host as a custom domain. It replaces a DNS record that conflicts, and
it takes the host from a different Worker without a question. So `install` looks up the host in DNS, and
refuses a host that has records unless `--replace-dns`. Each deploy stores the host in the plain var
`ASTERRA_HOSTNAME`. `upgrade` reads the host from the running version. A
`--hostname` that is not the stored host needs `--change-hostname`, also with `--yes`. An instance
without the var needs `--hostname`, and the next deploy stores it.

### Alias hosts

An instance has one origin. An alias host, for example the earlier host after a move,
is a custom domain of the same Worker, but the Worker only redirects it to the host (308, with the same
path and query). Each deploy stores the alias hosts in the plain var `ASTERRA_HOSTNAME_ALIASES`, and the
Worker reads the two vars for the redirect. A request for `/assets/*` goes to the assets before the Worker,
so the config of an instance with an alias host sets `run_worker_first: true`. Each request then starts
the Worker, and the Worker gets each static file from `env.ASSETS`. The smoke check checks the redirect of
each alias host, and the `Content-Security-Policy` of the shell from `_headers`. It also checks that a path
that is not a path of the web app gets the shell with the status `404`. wrangler never detaches a
custom domain, so a host that the instance had stays attached. `upgrade` thus keeps the earlier host and
each stored alias host as alias hosts: else one of them serves the whole app as a second origin. An alias
host that the instance does not have needs `--change-hostname`. The CLI cannot remove an alias host yet.

### Failed deploy

wrangler makes the new version live before it attaches the custom domains. If the
attach fails, `wrangler deploy` fails, but the new version serves the Worker. So `upgrade` reads the
version that runs. If it is not the version from before the deploy, `upgrade` rolls back, as after a
failed smoke check. A rollback does not detach a custom domain that the failed deploy attached.

### wrangler

The CLI does not depend on wrangler. It uses a wrangler on `PATH` with the major version
of the release and a version that is not older. Else it offers to install the tested version into its
cache folder with npm. It runs deploys and migrations with stdin closed, so wrangler asks nothing and
makes each resource by its name. It starts wrangler without a shell, so an argument with a space stays
one argument.

### Windows

On Windows, the wrangler of `PATH` is `wrangler.cmd`, which starts only through a shell. So
on Windows the CLI does not use the wrangler of `PATH`. It uses only the copy in its cache folder, which
it starts with Node, and it offers to install that copy.

### Account

The CLI gives `CLOUDFLARE_ACCOUNT_ID` to each wrangler command, so a run cannot change a
different account of the same login. wrangler prefers the `account_id` of a config file to that
variable, and it reads the config file of its working directory or of a folder above it. So the CLI
never starts wrangler in the working directory of the operator. It starts each wrangler command in a
temporary folder of its own, which has an empty config file.

### Releases and versions

A deploy makes a Worker version with the tag `asterra-<version>`. A secret
change also makes a Worker version, with the same code. The release of a version is the newest version
at or before it that a secret change did not make. `status` and `upgrade` show that release. `rollback`
goes to the newest version from before the running release, and gives its id to wrangler. Without an id,
wrangler goes to the deployment before. After a secret change, that deployment is the same release with
the earlier secrets. A version holds its secrets, so `rollback` compares the secret names of the two versions. If
they are different, it tells the difference and asks. A run without questions refuses. wrangler lists
the 10 newest versions, so `rollback` refuses when the list does not go back to the release before. The
rollback in `upgrade` goes to the version id from before the deploy.

### Upgrade check

`manifest.json` lists the migrations of the release. The CLI reads `d1_migrations`
of the instance. It refuses a migration that the release does not know (a downgrade), and a database
without `min_applied_migration` (`release.json`).

### Secrets

Secret values go to wrangler on stdin, never in an argument or a file of the CLI.
The CLI shows a new value one time, or writes it to the new file of `--secrets-out`. It makes that file
before it changes anything in Cloudflare. It gives each value to the operator when Cloudflare has it,
before the smoke check. So a path that does not work, or a failed smoke check, cannot lose
`ENCRYPTION_KEY`. A run without questions writes no secret and no API token to its output.
The CLI deletes `SETUP_TOKEN` after setup, because a valid token turns on **Start fresh**.

### Smoke check

`http.ts` sends the headers as given: `fetch` replaces `Sec-Fetch-Mode`, and the
assets router decides on that header.

### Questions

A run with `--yes`, or without a terminal, asks nothing. A question without a default
then stops the run and names its flag.

## Layout

| Path | What |
| --- | --- |
| `src/bin.ts`, `src/cli.ts` | The command, the parser and the help |
| `src/context.ts`, `src/errors.ts` | The context of a command (output, questions, environment), and the errors that the operator sees |
| `src/session.ts` | The bundle, the wrangler, the account and the instance of a command |
| `src/commands/install.ts`, `src/commands/upgrade.ts`, `src/commands/smoke.ts` | `install`, `upgrade` and `smoke` |
| `src/commands/manage.ts` | `status`, `rollback` and `secrets` |
| `src/commands/backup.ts` | `backup`, with `list`, `verify` and `prune` |
| `src/commands/restore.ts`, `src/commands/rebuild.ts`, `src/commands/undelete.ts` | `restore`, `restore --instance` and `undelete` |
| `src/backup/api.ts`, `src/backup/repo.ts`, `src/backup/crypto.ts` | The client of the `backups.*` API, the backup repository, and its encryption |
| `src/names.ts`, `src/config.ts` | Instance names, and the template and instance configs |
| `src/manifest.ts`, `src/bundle.ts` | The release manifest and the upgrade check, and the bundle loader |
| `src/wrangler.ts`, `src/auth.ts`, `src/cloudflare.ts` | Find or install wrangler, sign in, and the wrangler commands of an instance |
| `src/smoke.ts`, `src/http.ts`, `src/dns.ts` | The smoke check, and the DNS lookup of `install` |
| `src/setup.ts`, `src/secrets.ts`, `src/notes.ts`, `src/prompt.ts` | First-run setup, secret values, release notes, questions |
| `scripts/build-release.ts`, `scripts/check-release.ts` | `pnpm release:build` and `pnpm release:check` |
| `release.json` | `min_applied_migration` of the next release |
| `test/` | Unit tests with fakes of wrangler, HTTP and the terminal (`fakes.ts`) |

## Development

```sh
pnpm build && pnpm release:build    # the web app, then the release bundle in tools/cli/release
pnpm release:check                  # deploy dry runs of a new instance and of the development instance
node tools/cli/src/bin.ts --help    # run from source (Node strips the types)
pnpm --filter asterra build         # emit dist/, as the package ships it
pnpm test                           # includes tools/cli/test
```

`test/` starts wrangler only as a fake program on `PATH`, or as a fake file in a temporary cache folder.

To release: change `version` in `package.json`, merge, and publish a GitHub Release with the tag `v<version>`.
That starts the `release` workflow ([docs/self-hosting.md › Releases](../../docs/self-hosting.md#releases)).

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

# Design of the operator CLI

This document is for a person or an agent that changes the CLI. The [README](README.md) has the commands and
the options. The npm package does not contain this document.

## Contents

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
- [Backup repository](#backup-repository)
- [Layout](#layout)
- [Development](#development)

## One package, one version

The npm package holds the CLI and a prebuilt release bundle, so the
version of the CLI is the version of Asterra that it installs. `npx asterra@<version>` selects a release.

## Names

An instance name gives the prefix `asterra-<name>` of each Cloudflare name, so one account
can hold more than one instance. The Durable Objects belong to the Worker. An instance from before the
CLI keeps the prefix `soldock`, because its data is in resources with those names. The CLI never
changes the Worker name of an instance: a new Worker name makes new, empty Durable Objects. `--name`
gives the Worker `asterra-<name>` and the same prefix. `--prefix` with `--worker-name` gives the
instance from before the CLI. The CLI refuses each other mix, so the flags cannot put the resources of
one instance on the Worker of a different instance. `install` refuses a name whose database or Worker
exists.

## Template

The release build makes `wrangler.template.json` from the top level of
`apps/dock/wrangler.jsonc`: each resource name becomes a suffix, and the paths point into the bundle. A
key that `config.ts` does not know stops the build. The CLI then writes the config of one instance into
a temporary folder: the names, the Worker name, the custom domains and the var `ASTERRA_HOSTNAME`, never
an account.

## Host

The deploy attaches the host as a custom domain. It replaces a DNS record that conflicts, and
it takes the host from a different Worker without a question. So `install` looks up the host in DNS, and
refuses a host that has records unless `--replace-dns`. Each deploy stores the host in the plain var
`ASTERRA_HOSTNAME`. `upgrade` reads the host from the running version. A
`--hostname` that is not the stored host needs `--change-hostname`, also with `--yes`. An instance
without the var needs `--hostname`, and the next deploy stores it.

## Alias hosts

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

## Failed deploy

wrangler makes the new version live before it attaches the custom domains. If the
attach fails, `wrangler deploy` fails, but the new version serves the Worker. So `upgrade` reads the
version that runs. If it is not the version from before the deploy, `upgrade` rolls back, as after a
failed smoke check. A rollback does not detach a custom domain that the failed deploy attached.

## wrangler

The CLI does not depend on wrangler. It uses a wrangler on `PATH` with the major version
of the release and a version that is not older. Else it offers to install the tested version into its
cache folder with npm. It runs deploys and migrations with stdin closed, so wrangler asks nothing and
makes each resource by its name. It starts wrangler without a shell, so an argument with a space stays
one argument.

## Windows

On Windows, the wrangler of `PATH` is `wrangler.cmd`, which starts only through a shell. So
on Windows the CLI does not use the wrangler of `PATH`. It uses only the copy in its cache folder, which
it starts with Node, and it offers to install that copy.

## Account

The CLI gives `CLOUDFLARE_ACCOUNT_ID` to each wrangler command, so a run cannot change a
different account of the same login. wrangler prefers the `account_id` of a config file to that
variable, and it reads the config file of its working directory or of a folder above it. So the CLI
never starts wrangler in the working directory of the operator. It starts each wrangler command in a
temporary folder of its own, which has an empty config file.

## Releases and versions

A deploy makes a Worker version with the tag `asterra-<version>`. A secret
change also makes a Worker version, with the same code. The release of a version is the newest version
at or before it that a secret change did not make. `status` and `upgrade` show that release. `rollback`
goes to the newest version from before the running release, and gives its id to wrangler. Without an id,
wrangler goes to the deployment before. After a secret change, that deployment is the same release with
the earlier secrets. A version holds its secrets, so `rollback` compares the secret names of the two versions. If
they are different, it tells the difference and asks. A run without questions refuses. wrangler lists
the 10 newest versions, so `rollback` refuses when the list does not go back to the release before. The
rollback in `upgrade` goes to the version id from before the deploy.

## Upgrade check

`manifest.json` lists the migrations of the release. The CLI reads `d1_migrations`
of the instance. It refuses a migration that the release does not know (a downgrade), and a database
without `min_applied_migration` (`release.json`).

## Secrets

Secret values go to wrangler on stdin, never in an argument or a file of the CLI.
The CLI shows a new value one time, or writes it to the new file of `--secrets-out`. It makes that file
before it changes anything in Cloudflare. It gives each value to the operator when Cloudflare has it,
before the smoke check. So a path that does not work, or a failed smoke check, cannot lose
`ENCRYPTION_KEY`. A run without questions writes no secret and no API token to its output.
The CLI deletes `SETUP_TOKEN` after setup, because a valid token turns on **Start fresh**.

## Smoke check

`http.ts` sends the headers as given: `fetch` replaces `Sec-Fetch-Mode`, and the
assets router decides on that header.

## Questions

A run with `--yes`, or without a terminal, asks nothing. A question without a default
then stops the run and names its flag.

## Backup repository

The [README](README.md#the-backup-repository) has the format of the repository.

### Lock

A command that writes takes `<repo>/lock`, so two runs of cron cannot write at the same time. The
lock holds the process id, the host and a unique id, and the run touches it each 10 minutes. On SIGINT and
SIGTERM, a run removes its snapshot in progress and releases the lock. A later run takes over a stale lock: a
lock of a run on the same host whose process is not there, or a lock that nobody touched for 6 hours. The
takeover moves the stale lock aside with a rename, so two runs cannot both take it over.

### A run that lost its lock

A run touches and releases only the lock with its own id. Before each file that
it puts into the repository, each removal, and each write to the instance during a restore, it reads the lock
again. If a different run took over (for example, after this run was paused for hours), it stops there, and
removes its own incomplete snapshot folder. A run
can also pause between that check and the write. Thus the CLI never replaces a file of the repository: it puts
each file at its name with a hard link, which fails when the name has a file. A blob file that exists stays, and
the snapshot records the SHA-256 of that file. A file system without hard links (for example, exFAT or some
network mounts) gets a check for the name and a rename. There, a short window between the check and the rename
stays. In the worst case, one blob file of the snapshot of the other run gets a changed SHA-256, and `verify`
reports it.

### Blob versions

Each part of a blob download names the etag of the list. When the blob changes during the
download, the CLI reads the new version from the start, and the blob index keeps the etag and the size that it
read.

### Restore order

`restore` checks the SHA-256 of each file that it needs before the safety snapshot. Then
it restores each object: `restore_begin`, the upload of the missing blobs of that object, the rows, and
`restore_commit`. The blobs of a doc go up after the restore of its drive. After each `restore_begin`, the CLI
lists the blobs of that object again, because a live object can delete a blob after the first check. A room
deletes no picture from its start to its commit.

### Rebuild order

`restore --instance` checks the instance (empty directory, the same format, the same D1
migrations, the same `encryption_key_id`) and the SHA-256 of each file. It starts the directory and sends its
rows first, so a snapshot that the instance refuses changes nothing. Then it restores the mailboxes, the drives,
the calendars, the Chat states, the rooms and the documents. It uploads the blobs of each object after its start
and before its commit. It uploads the blobs of
the directory, and commits the directory last: that commit makes the instance live. Each object has the source
`<snapshot id>:<SHA-256 of its file>`, so a second run skips each committed object.

### Files

The CLI makes the folders with mode 0700 and the files with mode 0600. It writes each file
through a temporary name. It refuses a file name in a manifest that leaves the repository. The CLI makes no symbolic link. A read refuses a file that is a symbolic link, and a read, a write and a prune refuse a folder link that leaves the repository. Before a restore
uploads a blob, it checks the SHA-256 and the size of each blob file. Of two first runs at the same time, one
makes the repository and the other opens it. The CLI warns when the group or other users can open the folder of a plain
repository, for example after a copy from a NAS.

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

To release: change `version` in each `package.json` of the repository, merge, and publish a GitHub Release with the tag `v<version>`.
That starts the `release` workflow ([docs/self-hosting.md › Releases](../../docs/self-hosting.md#releases)).

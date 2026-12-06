# `archive` module

> Status: **first layer** — backups and the restore of one person or agent, through the `asterra` CLI. Retention,
> legal hold, exports and the DR copy are planned. Keep this README current as the module grows; it is the
> module's contract.

| | |
| --- | --- |
| **Purpose** | Backups and restores, then the archive and lifecycle features: Takeout and organization exports, retention policies, legal hold, eDiscovery, history imports and account deprovisioning (planned). |
| **Owns** | The `backups.*` operations, the list of the objects and blobs of a backup (`registry.ts`), and the backup rules of the D1 directory (`directory-tables.ts`). Each Durable Object class owns its own backup rules. |
| **Depends on** | `platform` (`platform/backup`), `identity`, `mail`, `drive`, `collab`, `calendar`, `chat`. |
| **Operations** | `backups.get_instance`, `backups.list_objects`, `backups.export_object`, `backups.list_blobs`, `backups.read_blob`, `backups.restore_begin`, `backups.restore_rows`, `backups.restore_commit`, `backups.write_blob`. Planned: `account.export`, `admin.export_*`, `admin.retention.*`, `admin.holds.*`, `admin.discovery.*`, `imports.*`. |
| **Data inventory** | See [Data inventory](#data-inventory). The backups are not in Cloudflare: the CLI keeps them. |

Public surface: `index.ts` only. Other domains must not import files from this folder directly.

## How a backup works

The instance keeps no backup. The `asterra` CLI pulls a logical copy of each object over the API, and writes it
into a backup repository: a folder on the computer that runs the CLI. Cron or a GitHub Actions schedule runs the
CLI. The operator can copy the folder to any storage (S3, R2, a NAS). The
[self-hosting guide](../../../../docs/self-hosting.md#backups) has the steps, and the
[CLI README](../../../../tools/cli/README.md#backups) has the repository format and the encryption.

This design adds no binding, no bucket, no Durable Object class and no cron trigger to the Worker. A backup reads
the instance through the same API as each other client, so the parity rule applies.

### The objects of a backup

| Kind | Store | Restore | Blobs (R2 key prefixes) |
| --- | --- | --- | --- |
| `directory` | D1 `DIRECTORY` | No | `chat/emoji/`, `feedback/` |
| `principal` | `PrincipalDO` | No | None |
| `mailbox` | `MailboxDO` | Yes | `mail/raw/<id>/`, `mail/drafts/<id>/` |
| `drive` | `DriveSpaceDO` | Yes | `drive/<id>/` |
| `document` | `DocumentDO` | Yes | `document/<id>/` |
| `calendar` | `CalendarDO` | Yes | None |
| `chat_room` | `ChatRoomDO` | No | `chat/<id>/` |

`backups.list_objects` lists the objects in stages: the directory, the principals (with the mailbox, drive and
calendar of each), the team mailboxes, the shared drives and the rooms. It lists the documents of a drive with
`parent: drive:<id>`. With `principal_id`, it lists only the objects of that person or agent.

Two classes have no backup (`EXCLUDED_CLASSES`): `MeetingDO` holds the live state of a call, and `ChatSearchDO`
is an index that the rooms make again. A test reads `wrangler.jsonc` and fails for a class that is not in
`KINDS` or in `EXCLUDED_CLASSES`. So a new class cannot be left out of the backups silently.

### Backup rules

Each Durable Object class exports a `*_BACKUP_TABLES` constant. It names each table of the class: `"copy"`, or
`{ skip: reason }`. The export reads the tables from `sqlite_master`, and it fails for a table that has no rule.
So a migration that adds a table must also add its rule. A test adds an unknown table and checks that the export
fails.

The export skips these tables:

- Outboxes and the tables of jobs in progress (transfers, uploads, link jobs). A restore must not send old work
  again.
- Idempotency tables. A request after a restore is a new request.
- Sessions, sign-in codes, OAuth requests, the setup lock and the caches of link previews (D1).
- The old webhook tables `webhooks` and `chat_webhooks` from before migration 0013. They can hold a signing
  secret as plaintext, and `webhook_endpoints` holds each endpoint.

Sealed columns (see [Encryption of stored secrets](../../../../docs/self-hosting.md#encryption-of-stored-secrets))
stay sealed in the backup. Password hashes and token hashes stay hashes.

### The export format

`backups.export_object` returns pages of records, at most `max_bytes` of JSON in each page (4 KiB to 4 MiB):

1. `header`: the kind, the id, the format and the schema version of the object.
2. `ddl`: each table, index, trigger and view, from `sqlite_master`.
3. `rows`: the rows of each copied table, in pages by `rowid` (or by the primary key of a `WITHOUT ROWID`
   table). A blob value is `{ "$b64": "..." }`.
4. `sequence`, `fts_config`: `sqlite_sequence` and the configuration of each FTS5 table. The export copies an
   FTS5 table by its rows, not by its shadow tables.
5. `end`: the count of the rows of each table.

Each answer has `untrusted: true`, because the rows hold mail and other content from outside.

A snapshot is not a point in time. The CLI reads the objects one after the other, so two objects can come
from different times. One object comes from one time:

- The first page gives a change stamp in its cursor: an id of the SQLite instance and `total_changes()`.
- A later page compares the stamp. If a write changed the object between two pages, the page gives
  `conflict`, and the CLI starts the export of that object again (three tries).
- After the third try, the CLI asks with `allow_changes: true`. The pages then can come from different
  times, and the manifest marks the object `consistent: false`. `backup` and `restore` warn about it.
- The D1 directory is the exception. D1 gives no change stamp, so the pages of the directory can come from
  different times. A directory export of more than one page gets `consistent: false` in the manifest, with no
  warning, because no command restores the directory yet.

`backups.read_blob` takes the `etag` of the blob version. Each part is a ranged read with `etagMatches`, so a
blob that changes between two parts gives `conflict`. The CLI then reads the new version from the start.

## How a restore works

A restore replaces one object with the object of a snapshot. The CLI restores the mailbox, the drive, the
documents of the drive and the calendar of one person or agent, in that order. `--only` restores a part of
them. For each object, the CLI uploads the missing blobs after `restore_begin` and before the rows, so no
restored row points to a blob that R2 does not have.

1. `backups.restore_begin` checks the schema of the snapshot. It refuses a name that a restore cannot use, a
   statement that is not a `CREATE` of the correct type, and a snapshot with a schema version that is newer
   than the class.
   Each item must make the item that it names, with one statement. A restore makes tables and indexes only: it
   refuses a trigger, a view and a virtual table that is not FTS5. A trigger or a view of a changed snapshot could
   do work in the object, and no class that a restore changes has one.
2. `backups.restore_rows` puts the rows into staging tables (`__restore_<table>`). Each call has a `seq`, so a
   call that the CLI sends again does nothing. Nothing that the object uses changes in this step.
3. `backups.restore_commit` needs the `end` record, and the staged rows must match its counts. It replaces the
   whole store in one transaction, with `defer_foreign_keys`: it drops each table, makes the schema of the
   snapshot and copies the staged rows. It deletes each row that points to a row that is not in the snapshot
   (`PRAGMA foreign_key_check`), and returns the count in `orphan_rows`. Then it makes the indexes. In the same transaction, the class runs its own migrations, so a snapshot of an older release ends
   at the schema of this release, and stops the work of the snapshot (below). If one part fails, the
   transaction rolls back, and the object keeps its data. A second commit of the same restore returns
   `already_committed` and sets the alarm again. Thus a commit that fails after its transaction gets its alarm when
   the CLI sends it again.

In the transaction of the commit, each class stops the work that the old data can start again. After the commit,
the object sets its alarm again and closes each WebSocket with code 1012, so the clients load the new state:

| Class | After a restore |
| --- | --- |
| `MailboxDO` | A queued delivery becomes failed ("Not sent: the mailbox was restored from a backup"). A draft event is done. No agent draft waits after the restore: a draft with a decision in the live mailbox keeps its live row, and each other draft that waits (in the snapshot or in the live mailbox) is canceled, with an event for the directory and the webhooks. The version goes up. The pause of the deliveries stays as it was before the restore |
| `DriveSpaceDO` | The version goes up. An item that moved to a different drive after the snapshot stays there: the drive drops the copy of the snapshot and keeps the note of the move. The mark of each move into the drive that is done (`imports`, seq -1) also stays, so a late repeat of that move does not import its items again |
| `CalendarDO` | A new change feed, so a client syncs again. A reminder that is past due goes into the log without a send. The alarm is set again |
| `DocumentDO` | The revision goes past each revision that a writer read, so a writer with an old revision cannot write. The sweep of unused attachments gets its alarm again |

The restore of a document needs `drive_id`, and the drive must name the document. A doc that moved to a different
drive gets `not_found`, and the CLI skips it, so a restore of a person does not change a doc that a shared drive
holds now. The drive keeps the note of a move for a limited time; after that time, this check cannot see the move.
A restore refuses a deleted principal, an object that does not exist, and a restore id that is not the current
one.

### What a restore does not do

- It does not restore Chat, the D1 directory, a team mailbox or a shared drive. `backups.restore_begin` refuses
  these. The backup holds them, for a full rebuild later.
- It does not change the account of the person: the password, the tokens, the sessions and the roles stay.
- It brings back the shares and the calendar access of the snapshot. A share that somebody removed after the
  snapshot comes back. The CLI tells the operator before the restore.
- A drain of the mailbox or the drive that runs at the time of the commit can finish against the restored rows.
- Other objects can keep old hints about the restored object, for example an entry in the "Shared with me"
  list of a different person, or a count in the directory. The next change of the object corrects most of
  them.
- It does not bring back a file that somebody moved into the drive after the snapshot. The restored drive does
  not have it, and the shared drive that it came from keeps only the note of the move. The safety snapshot of the
  restore has it.

### Limits of one object

The commit runs in one request, in one transaction. It copies each row, makes the FTS5 index again and makes each
index. A local measurement in `wrangler dev` gave these values (one run, not a production load test):

| Mailbox | Store before | Store with the staged rows | Commit |
| --- | --- | --- | --- |
| 4,000 messages of 8 KB, 67 MB of records | not measured | not measured | about 1 s |
| 20,000 messages of 8 KB, 335 MB of records | 452 MB | 791 MB | about 6 s |

- CPU: Cloudflare stops a request after 30 s of CPU, unless `limits.cpu_ms` in `wrangler.jsonc` sets more. By the
  measurement, a mailbox with more than approximately 1.5 GB of records can pass that limit. Then each commit
  rolls back, and the object stays as it was.
- Storage: the staged rows and the store are in the object at the same time, so a restore needs approximately
  twice the size of the object. The commit drops each staging table after its copy. An object near the limit of
  10 GB for each Durable Object cannot restore.

## Authorization

- Each operation has `callers: ["human"]`, and the handler requires the org role `owner`. An admin, a member, an
  agent and a service account get `forbidden`.
- `backups.read` permits the export operations, and `backups.restore` permits the restore operations. The two
  scopes are in `OWN_KEY_SCOPES`: only the owner can give them to a token of the owner. An admin cannot give them,
  and they are not agent scopes.
- Only an API token can call these operations. The handler refuses a browser session of the owner with
  `forbidden`, although the session holds the two scopes. No page of the web app calls them, so a stolen session
  cannot copy the mail of each person.
- A token for cron needs only `backups.read`. Keep the restore token apart, and create it only for a restore.
- Each denied call goes into the audit log. `get_instance`, the first page of each `export_object` and of each
  `list_blobs` prefix, `restore_begin` (with the snapshot id), `restore_commit` and each `write_blob` go into the
  audit log when they succeed.
- `write_blob` writes only blobs of a mailbox, a drive or a doc of a person or an agent that is not deleted. A
  blob of a doc needs `drive_id`, and the drive must name the doc. The CLI writes the blobs of a doc after the
  restore of its drive. A restored blob gets the content type that the product gives to its prefix.
- `restore_commit` checks again that the person or agent is not deleted, and for a doc that the drive names it.
  Only `restore_begin` makes the restore state in an object: a later step without a start changes nothing.
- `get_instance` returns `encryption_key_id`: the first 8 bytes of an HMAC of `ENCRYPTION_KEY`, never the key.
  The CLI compares it before a restore, and warns when the sealed values of the snapshot do not open.

## Data inventory

| State | Where | Notes |
| --- | --- | --- |
| The restore state | `__backup_state` in the SQLite store of each object that a restore changed | The current restore id, the schema of the snapshot, the last `seq` and the committed restore id. Never in a backup |
| Staging tables | `__restore_<table>` in the same store | Only between `restore_begin` and `restore_commit`. The commit drops them, and the next `restore_begin` drops the tables of a restore that did not commit |
| Backup repositories | The computer of the operator, or the storage that the operator selects | Not in Cloudflare. See the [CLI README](../../../../tools/cli/README.md#backups) |

The export, the restore and the drop of a table ignore each table with the prefix `sqlite_`, `_cf_`,
`__miniflare_` (in `wrangler dev`), `__backup_` or `__restore_`.

## Planned

- A restore of Chat, of team mailboxes and of shared drives, and a full rebuild of an instance.
- A stream route for large blobs, in place of base64 parts.
- Retention, legal hold, eDiscovery, exports and imports.

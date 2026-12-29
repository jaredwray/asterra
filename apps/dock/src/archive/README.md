# `archive` module

> Status: **first layer** — backups, the restore of one person or agent, of one team mailbox, of one shared drive and
> of one room, and the rebuild of a lost instance, through the `asterra` CLI. Retention,
> legal hold, exports and the DR copy are planned. Keep this README current as the module grows; it is the
> module's contract.

| | |
| --- | --- |
| **Purpose** | Backups and restores, then the archive and lifecycle features: Takeout and organization exports, retention policies, legal hold, eDiscovery, history imports and account deprovisioning (planned). |
| **Owns** | The `backups.*` operations, the rebuild routes `/auth/setup/rebuild/*` (`rebuild.ts`), the list of the objects and blobs of a backup (`registry.ts`), and the backup rules and the restore order of the D1 directory (`directory-tables.ts`). Each Durable Object class owns its own backup rules. |
| **Depends on** | `platform` (`platform/backup`), `identity`, `mail`, `drive`, `collab`, `calendar`, `chat`. |
| **Operations** | `backups.get_instance`, `backups.list_objects`, `backups.export_object`, `backups.list_blobs`, `backups.read_blob`, `backups.restore_begin`, `backups.restore_rows`, `backups.restore_commit`, `backups.write_blob`, `backups.undelete_principal`. Planned: `account.export`, `admin.export_*`, `admin.retention.*`, `admin.holds.*`, `admin.discovery.*`, `imports.*`. |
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

| Kind | Store | Restore (`KINDS.restore`) | Blobs (R2 key prefixes) |
| --- | --- | --- | --- |
| `directory` | D1 `DIRECTORY` | Rebuild only (`instance`) | `chat/emoji/`, `feedback/` |
| `principal` | `PrincipalDO` | Rebuild only (`instance`) | None |
| `mailbox` | `MailboxDO` | `--user` and rebuild (`user`) | `mail/raw/<id>/`, `mail/drafts/<id>/` |
| `drive` | `DriveSpaceDO` | `--user` and rebuild (`user`) | `drive/<id>/` |
| `document` | `DocumentDO` | `--user` and rebuild (`user`) | `document/<id>/` |
| `calendar` | `CalendarDO` | `--user` and rebuild (`user`) | None |
| `chat_room` | `ChatRoomDO` | `--room` and rebuild (`user`) | `chat/<id>/` |

A team mailbox and a shared drive are a `mailbox` and a `drive`: `asterra restore --team-mailbox` and
`--shared-drive` restore them. A test checks that each kind with a class has `backupRestore`, and that the kinds
with `user` are the kinds of `LIVE_RESTORE_KINDS`, which the operations accept.

`backups.list_objects` lists the objects in stages: the directory, the principals (with the mailbox, drive and
calendar of each), the team mailboxes, the shared drives and the rooms. It lists the documents of a drive with
`parent: drive:<id>`. With `principal_id`, it lists only the objects of that person or agent. With `object_id`, it
lists only that team mailbox, shared drive or room: a deleted shared drive or room gets `not_found`. The CLI uses it
to check the object before a restore, and for the safety snapshot of the object.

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
- The D1 directory has no change stamp, and D1 has no transaction across calls. Thus the first page copies the
  rows of each copied table into `__backup_export_rows`, in one batch (`exportDirectoryPage` in
  `platform/backup/d1-export.ts`). A batch is one transaction, so the copy is one time. Each later page reads only
  the copy, and the last page deletes it. A write during the export does not stop it. The cursor starts with `x:`.
- A first page with an `idempotency_key` stores the key with its snapshot. While the snapshot exists, a retry of
  that first page gives the first page of the same snapshot and makes no new one. The last page deletes the
  snapshot, so the retry of a first page that was also the last page reads a new snapshot (a new state, but one
  state). The CLI sends a new key for each try of an export.
- A directory snapshot has limits. At most 2 exist at one time. A snapshot that no page read for 15 minutes goes
  (an export that stopped): the first page of each export and the hourly job delete it. When 2 exist, a new export
  deletes a snapshot that no page read for 5 minutes. The time of the first page is the end of its copy, so a long
  copy does not look idle. A D1 database that is
  larger than 512 MiB gets no snapshot. This limit is provisional, because the time of a copy on Cloudflare is not
  measured yet. A copy that fails (a value with bytes, which JSON cannot hold, or a limit of D1) leaves nothing. In
  these cases the page gives `conflict`, and the CLI reads the directory live with `allow_changes` after three
  tries, as for an object. A retry of the last page also gives `conflict`, because the last page deleted the
  snapshot. A fresh start of setup and the commit of a rebuild drop the snapshots.

`backups.read_blob` takes the `etag` of the blob version. Each part is a ranged read with `etagMatches`, so a
blob that changes between two parts gives `conflict`. The CLI then reads the new version from the start.

## How a restore works

A restore replaces one object with the object of a snapshot. The CLI restores the mailbox, the drive, the
documents of the drive and the calendar of one person or agent, in that order. `--only` restores a part of
them. `--team-mailbox` restores one team mailbox, `--shared-drive` one shared drive and then its documents, and
`--room` one room. The CLI finds the object in the snapshot by its id, or by its address or name in the directory of
the snapshot. For each object, the CLI uploads the missing blobs after `restore_begin` and before the rows, so no
restored row points to a blob that R2 does not have.

1. `backups.restore_begin` checks the schema of the snapshot. It refuses a name that a restore cannot use, a
   statement that is not a `CREATE` of the correct type, and a snapshot with a schema version that is newer
   than the class.
   Each item must make the item that it names, with one statement. A restore makes tables, indexes and the
   triggers of the class: it refuses a view, a virtual table that is not FTS5, and a trigger whose statement is not
   a `CREATE TRIGGER` of the migrations of the class (`RestoreHooks.triggers`, only `PrincipalDO` has triggers). A
   trigger or a view of a changed snapshot could do work in the object.
2. `backups.restore_rows` puts the rows into staging tables (`__restore_<table>`). Each call has a `seq`, so a
   call that the CLI sends again does nothing. Nothing that the object uses changes in this step.
3. `backups.restore_commit` needs the `end` record, and the staged rows must match its counts. It replaces the
   whole store in one transaction, with `defer_foreign_keys`: it drops each table, makes the schema of the
   snapshot, sets the options of each FTS5 table and copies the staged rows. FTS5 refuses `secure-delete` after a
   write in the same transaction, and the runtime binds each number as a REAL, so the options come first, and an
   integer option goes through `CAST(? AS INTEGER)`. It deletes each row that points to a row that is not in the snapshot
   (`PRAGMA foreign_key_check`), and returns the count in `orphan_rows`. Then it makes the indexes, and then the triggers, so a trigger that counts rows does not count the copied rows again. In the same transaction, the class runs its own migrations, so a snapshot of an older release ends
   at the schema of this release, and stops the work of the snapshot (below). If one part fails, the
   transaction rolls back, and the object keeps its data. A second commit of the same restore returns
   `already_committed` and sets the alarm again. Thus a commit that fails after its transaction gets its alarm when
   the CLI sends it again.

In the transaction of the commit, each class stops the work that the old data can start again. After the commit,
the object sets its alarm again and closes each WebSocket with code 1012 (`CHAT_SOCKET_CLOSE.restored` and
`EVENTS_SOCKET_CLOSE.restored`). The client then opens a new socket. The web app loads an open room again:

| Class | After a restore |
| --- | --- |
| `MailboxDO` | A queued delivery becomes failed ("Not sent: the mailbox was restored from a backup"). A draft event is done. No agent draft waits after the restore: a draft with a decision in the live mailbox keeps its live row, and each other draft that waits (in the snapshot or in the live mailbox) is canceled, with an event for the directory and the webhooks. The version goes up. The mail in Trash and Spam gets all the days of [auto delete](../mail/README.md#auto-delete) again. From the start of the restore to its commit, auto delete stops, so it deletes no raw object that a restored message needs. The pause of the deliveries stays as it was before the restore |
| `DriveSpaceDO` | The version goes up. A deleted shared drive refuses the restore (`conflict`). An item that moved to a different drive after the snapshot stays there: the drive drops the copy of the snapshot and keeps the note of the move. The mark of each move into the drive that is done (`imports`, seq -1) also stays, so a late repeat of that move does not import its items again. A shared drive writes its name and its members to the D1 index again (`shared_drives`, `shared_drive_members`), for each member of the snapshot and each member before the restore. A member that is not in the snapshot loses its row. The role of everyone in the organization (`everyone`) and the general access of each item (`general_access`) come from the snapshot. An item stays public only when it is public in the live drive just before the commit. A rebuild takes the snapshot as it is. The live rows of `index_outbox` stay, with a `gen` above each live `gen`, as in `ChatRoomDO` |
| `CalendarDO` | A new change feed, so a client syncs again. A reminder that is past due goes into the log without a send. The alarm is set again |
| `DocumentDO` | The revision goes past each revision that a writer read, so a writer with an old revision cannot write. The sweep of unused attachments gets its alarm again |
| `ChatRoomDO` | The stamps of the room states move past each stamp that a principal or the search index kept (they become the time in milliseconds). The room sends its state to the directory and to the `PrincipalDO` of each member. That is each member of the snapshot and each member before the restore, so `chat_members` gets the members of the snapshot. After the commit, a member that is deleted now leaves the room again, as at the delete (`afterRestore`). The room deletes its rows in the search index, and then sends each message to it again. It gives the Drive grants again, for each file of the snapshot and each file before the restore. It ends the live calls and the call of the snapshot: their meetings become `cancelled`. In a live instance, the next message seq and the version move past the live values, so a client loads the messages again. The live rule of who can send in the room of a meeting stays. The live outbox rows for a member, a principal or a grant stay, and so does the delete of a link preview picture that no restored message uses. Each row gets a `gen` above each live `gen`. Thus a write that started before the commit cannot delete a row of the restore. In a rebuild, the search index is empty, and the backup copies each principal before each room |
| `PrincipalDO` (rebuild only) | A scheduled message that was due, or that the object sent at the time of the snapshot, becomes failed ("Not sent: the instance was restored from a backup"). The alarm is set again |

The restore of a document needs `drive_id`, and the drive must name the document. A doc that moved to a different
drive gets `not_found`, and the CLI skips it, so a restore of a person does not change a doc that a shared drive
holds now. The drive keeps the note of a move for a limited time; after that time, this check cannot see the move.
A restore refuses a deleted principal, an object that does not exist, and a restore id that is not the current
one. Bring a deleted principal back first ([Undelete a principal](#undelete-a-principal)).

### The members of a restored team mailbox, shared drive or room

- A team mailbox keeps its members and its access for the organization of now. They are in D1 (`team_mailbox_members`
  and `team_mailboxes`), and the restore of the mailbox does not change them.
- A shared drive and a room get the members of the snapshot, with their roles. A person or agent that got access
  after the snapshot loses it, and a member that left after the snapshot comes back.
- A member of a room that is deleted now leaves the room again after the commit, as at the delete
  (`removeDeletedPrincipalFromRooms`). An owner hands the room to the next member. After an undelete, a member adds
  the principal again.
- A member of a shared drive that is deleted now stays a member, as a delete leaves it. It gets no access, because a
  deleted principal cannot sign in or use a token. An undelete gives the access back.
- A deleted shared drive or room cannot come back in a live instance. The handler reads the index: a delete removes
  the `chat_rooms` row (`not_found`) and sets `shared_drives.deleted_at` (`conflict`). The index can be behind the
  object, so the object also refuses the start and the commit (`conflict`). Only a rebuild brings it back. A
  rebuild step (`isRebuildStep`: a start with `source`, or a later step of a restore that started with a source)
  skips this check, so a cut rebuild resumes past a deleted drive of its snapshot. A hold alone does not make a step
  a rebuild step: a hold can stay after a rebuild that a different directory replaced.
- The commit of a live restore ends a hold that an old rebuild left in the object. So the work after the restore runs
  at once, and the alarm does its work again.
- The room of a meeting keeps the live rule of who can send (`meeting_send`, `meeting_host_id`,
  `meeting_send_rev`). The meeting owns that rule, and the restore does not change the meeting.

### Undelete a principal

`backups.undelete_principal` undoes `directory.delete_principal` (`asterra undelete`). A delete keeps the
`principals` row and does not erase the objects of the principal, so the undelete brings back their data as it was
at the delete. A restore of the objects after it is necessary only to roll them back to a snapshot.

- The input is the id and the addresses: the primary and the aliases. Each alias has the form of
  `directory.add_mailbox_alias` (`AliasAddress`), so `directory.remove_mailbox_alias` can remove it. The CLI reads
  the addresses from the `addresses` rows of the directory of the newest instance snapshot in which the principal has
  addresses. The handler normalizes them and refuses a duplicate, a domain that is not saved, and an address that a
  different mailbox has (`conflict`).
- One D1 transaction (`undeletePrincipal` in `identity/store.ts`) clears `deleted_at`, writes the name columns
  again, and inserts the addresses. The update checks again in its SQL that the row has the `deleted_at` that the
  handler read, that its data is not erased (`erased_at`), that the sponsor of an agent is not deleted, and that no
  directory reset runs. The insert runs only
  after that update (`changes() = 1`), and the keys and triggers of the address tables refuse an address that a
  parallel call took. Then nothing changes. The rows that the insert returns tell if it ran: D1 counts the rows of
  triggers in `meta.changes`.
- The principal comes back archived. It cannot sign in before `directory.restore_principal`, which needs a
  credential with each human scope. Mail to its addresses arrives again.
- Not back, because the delete removed them: the password and the two-step secrets (an old hash from a backup can
  be a password that the organization replaced for a reason), the tokens and OAuth grants (they stay revoked), the
  sessions, the invite link, the team mailbox memberships, the mailbox grants and the webhooks.
- Back by itself, because the delete left it: the role, the scopes of an agent, the mail approval rule of the own
  mailbox of an agent (`mail_approval`, `approved_recipients`, `auto_cc`), the shared drive memberships, the
  direct shares in other drives and each Chat room that the delete did not leave. The archived state holds all of
  them until an owner restores the principal.
- The delete turned off the auto labels and the sign-in codes of the mailbox. They stay off: the person turns them
  on again.
- A principal that is not deleted does not change (`undeleted: false`), so a second run of the CLI goes on.

### What a restore does not do

- It does not restore the D1 directory or the Chat state of a principal (`PrincipalDO`). `backups.restore_begin`
  refuses these. Only the rebuild of a lost instance (below) puts them back.
- It does not change the account of the person: the password, the tokens, the sessions and the roles stay.
- It brings back the shares and the calendar access of the snapshot. A share that somebody removed after the
  snapshot comes back. The CLI tells the operator before the restore.
- A drain of the mailbox or the drive that runs at the time of the commit can finish against the restored rows.
- Other objects can keep old hints about the restored object, for example an entry in the "Shared with me"
  list of a different person, or a count in the directory. The next change of the object corrects most of
  them.
- A room drops the live rows of its other outboxes: webhook events, notifications and activities from before the
  commit do not go out. A live delete of a link preview picture stays only when no restored message uses the
  picture. From the start of a live restore to its commit, the room deletes no picture (`picturesPaused`). The pause
  starts before the begin, and the begin waits for a delete that runs. Each rows step moves the pause on, so only a
  restore that stopped for 24 hours ends it. A begin that fails ends it at once. After the begin, the CLI checks
  again which blobs R2 has, and writes each blob that is not there. Before the CLI writes a picture of the room,
  `backups.write_blob` also removes the wait to delete that picture and waits for a delete that runs (`keepBlob`). A picture of a message that the restore
  removed, and that the live room did not delete, stays in R2 with no reference.
- It does not bring back a file that somebody moved into the drive after the snapshot. The restored drive does
  not have it, and the shared drive that it came from keeps only the note of the move. The safety snapshot of the
  restore has it.

## How a rebuild works

The rebuild puts a whole instance back into a new install, after the loss of the Cloudflare account or of its data
(`asterra restore --instance`). The operator installs the release of the snapshot, sets `SETUP_TOKEN` and the old
`ENCRYPTION_KEY`, and does not run setup. The steps for the operator are in the
[self-hosting guide](../../../../docs/self-hosting.md#rebuild-a-lost-instance).

The rebuild routes are not operations: no principal exists yet to call an operation. They are in `rebuild.ts`:

| Route | What it does |
| --- | --- |
| `GET /auth/setup/rebuild` | The answer of `backups.get_instance`, with `directory` (`empty` or `has_accounts`) and the state of the last rebuild (`staging` or `committed`, with its snapshot id) |
| `POST /auth/setup/rebuild/objects` | Starts the restore of one object (`RebuildBeginInput`). The directory starts first, and each other object must have its `snapshot_id`. Gives `already_restored` for an object whose last commit came from the same `source` |
| `POST /auth/setup/rebuild/objects/{restore_id}/rows` | Stages the next records, as `backups.restore_rows` |
| `POST /auth/setup/rebuild/objects/{restore_id}/commit` | Commits one object. The commit of the directory makes the instance live |
| `GET`, `POST /auth/setup/rebuild/blobs` | Lists the blobs under a prefix with their sizes, and writes a blob (the core of `backups.write_blob`) |

The CLI does the steps in this order:

1. It checks the instance (`GET /auth/setup/rebuild`): the directory is empty, the backup format is the same, the
   D1 migrations are exactly the migrations of the snapshot, and the `encryption_key_id` is the same. It checks
   the SHA-256 of each file of the snapshot before it changes anything.
2. It starts the directory and sends its rows. A snapshot that the instance cannot take stops here, before a
   change.
3. For each object (mailboxes, drives, calendars, Chat states, rooms, then the documents of each drive), it starts
   the object, sends the rows, uploads the blobs that the instance does not have, and commits.
4. It uploads the blobs of the directory, then commits the directory. That commit is one D1 batch.

### The restore of the directory

The D1 directory has no transaction across calls, so `platform/backup/d1-restore.ts` makes each step one batch:

- `begin` refuses a directory with a principal, a reset of setup that is under way, a different list of
  migrations, a snapshot without a table of `DIRECTORY_RESTORE_ORDER`, and a snapshot that is not the snapshot of a
  rebuild that started. Its batch has the guard too, so a second
  rebuild that went live first keeps its state. It never runs a statement of
  the snapshot: the schema of the release stays. It keeps its state in the D1 table `__backup_state`.
- `rows` stages the rows of each copied table in `__restore_<table>`, with `json_each` on one JSON value of at most
  400 KB. Each column must be a column of the table of this release (or `__rowid`). It does not stage
  `d1_migrations`: `begin` compares it.
- `commit` checks that the `end` record has a count for each copied table, checks the counts one time for each
  restore, and deletes each staged row that points
  to a row that is not in the snapshot (`PRAGMA foreign_key_list` of each table, ten passes at most). A retry of a
  commit that failed after these deletes does not count again. Then one batch, with
  `defer_foreign_keys`, deletes the rows of each copied table in the reverse of `DIRECTORY_RESTORE_ORDER`, copies the
  staged rows in that order, puts back `sqlite_sequence`, and runs `directoryRebuildStatements`:
  - The lock of a reset that stopped (a token after its `expires_at`) goes, because other writes of the directory
    see each lock with a token as active.
  - Each row of `oauth_requests` goes. Before the commit, anybody can register an OAuth client and start an
    authorization, and the copy replaces `oauth_clients`.
  - Chat presence goes to offline.
  - Each API token with `backups.restore` is revoked. Each other token and each OAuth grant of the snapshot works.
  - With `lost_sealed_secrets`, two-step verification goes off for each person.

  The batch then sets `committed_snapshot`.

The first statements of each batch are guards: inserts of a NOT NULL value that is a `CASE` with no `ELSE`. One
fails, and the batch rolls back, when a newer rebuild started, when the directory has a principal, or when a reset
of setup holds `setup_lock` (`directoryEmptyGuard` in `directory-tables.ts`). The archive module gives the empty
guard as a statement, so `d1-restore.ts` puts no SQL text of a caller into a query. A test checks
that `DIRECTORY_RESTORE_ORDER` holds each copied table that D1 has.

### The hold of the objects

The objects commit before the directory, so an alarm of a restored object could read a directory with no
principal and do wrong work that it cannot undo. The rebuild start of an object sets a hold (the snapshot id) in
its `__backup_state`, and the commit does not run `afterCommit`. The first step of the alarm of each restored class
is `rebuildHold`:

- With no hold, the alarm runs.
- While the directory is empty, the object waits: 1 minute, then twice as long each time, at most 15 minutes.
- When the directory has principals and the D1 `committed_snapshot` is the hold, the work of the class after a
  restore runs, and then the hold ends. When that work fails, the alarm runs again with the hold.
- When a different directory is live (somebody ran setup during a rebuild), the object deletes its alarm and does
  no work.

The commit of the directory writes the principals and `committed_snapshot` in one batch, so `rebuildHold` reads
the principals first. An error of D1 other than a missing `__backup_state` goes up, and the alarm runs again. A
fresh start of setup drops `__backup_state`.

### Resume

The CLI gives each object a `source`: `<snapshot id>:<SHA-256 of the object file>`. A start with the source of the
last commit of the object changes nothing and gives `already_restored`, so a second run after a failure skips each
committed object. It uploads the blobs of an object after its start and before its commit, and only the blobs that
the instance does not have with the same size. A run after the commit of the directory finds the state `committed`
with the same snapshot and a directory with accounts, and stops ("already rebuilt"). A run with a different snapshot
than the rebuild that started refuses: the objects of the first snapshot would keep their data and their hold.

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
  `list_blobs` prefix, `restore_begin` (with the snapshot id), `restore_commit`, each `write_blob` and an undelete that
  changed the directory (with the addresses that came back) go into the audit log when they succeed. An undelete of a service account also goes into
  its activity log.
- `write_blob` writes only blobs of a mailbox, a drive, a doc or a room that a restore can change: of a person or an
  agent that is not deleted, a team mailbox, a shared drive that is not deleted, or a room that exists. A
  blob of a doc needs `drive_id`, and the drive must name the doc. The CLI writes the blobs of a doc after the
  restore of its drive. A restored blob gets the content type that the product gives to its prefix.
- `restore_commit` checks again that the person or agent, the shared drive or the room is still there, and for a
  doc that the drive names it.
  Only `restore_begin` makes the restore state in an object: a later step without a start changes nothing.
- `get_instance` returns `encryption_key_id`: the first 8 bytes of an HMAC of `ENCRYPTION_KEY`, never the key.
  The CLI compares it before a restore, and warns when the sealed values of the snapshot do not open.
- The rebuild routes need the `SETUP_TOKEN` Worker secret as a bearer token (`authorizeSetup` of `identity`).
  Without the secret they give `unavailable`. They refuse a request with an `Origin` header (`forbidden`), so a
  page in a browser cannot call them. Each route except the status refuses a directory with an account, and a
  reset of setup that is under way (`conflict`). The commit of the directory refuses a different
  `encryption_key_id` unless `lost_sealed_secrets` is set.
- The rebuild writes audit lines with the actor `operator` and the credential `setup_token`:
  `auth.rebuild_begin` for each object, `auth.rebuild_blob` for the first part of each blob,
  `auth.rebuild_commit` for the directory, and each denied call.

## Data inventory

| State | Where | Notes |
| --- | --- | --- |
| The restore state | `__backup_state` in the SQLite store of each object that a restore changed | The current restore id, the schema of the snapshot, the last `seq`, the committed restore id, the `source` of the last commit and the `hold` of a rebuild. Never in a backup |
| The wait of a hold | The key `__backup_hold_wait` in the storage of an object under a hold | The last wait of `rebuildHold`. Deleted when the hold ends |
| The snapshots of the directory exports | `__backup_export` and `__backup_export_rows` in D1 | For each export that runs: its id, the idempotency key of its first page, its start time, the time of its last page, the schema, the migrations count, the AUTOINCREMENT counters, the copied tables with their columns, and each copied row as JSON. That is a copy of the directory, with the hashes and sealed values that D1 has. The last page of the export deletes it, and the first page of each export and the hourly job delete a snapshot that no page read for 15 minutes. A fresh start of setup and the commit of a rebuild drop the tables. Never in a backup (`isInternalName`) |
| The rebuild state of the directory | `__backup_state` in D1 | The current restore id, the snapshot id, the staged tables, the last `seq`, the restore id whose counts the commit checked, the dropped orphan rows, `committed_snapshot` and `committed_at`. A begin deletes each earlier key, and a fresh start of setup drops the table. Never in a backup (`isInternalName`) |
| Staging tables of the directory | `__restore_<table>` in D1 | Only during a rebuild. The commit drops them, and the next start drops what a failed rebuild left |
| Staging tables | `__restore_<table>` in the same store | Only between `restore_begin` and `restore_commit`. The commit drops them, and the next `restore_begin` drops the tables of a restore that did not commit |
| Backup repositories | The computer of the operator, or the storage that the operator selects | Not in Cloudflare. See the [CLI README](../../../../tools/cli/README.md#backups) |

The export, the restore and the drop of a table ignore each table with the prefix `sqlite_`, `_cf_`,
`__miniflare_` (in `wrangler dev`), `__backup_` or `__restore_`.

## Planned

- A commit of the directory in parts, for a directory too large for one D1 batch.
- A stream route for large blobs, in place of base64 parts.
- Retention, legal hold, eDiscovery, exports and imports.

# `collab` module

> Status: **started**. `DocumentDO` holds the content of one doc or one sheet, with a revision
> counter, and the attachments of the document (the images of a doc). A doc also has a log of its
> recent changes, so a write from an old revision can merge. People and agents change a doc at the same time through
> [its socket](#the-socket-of-a-doc), and a sheet has [a socket](#the-socket-of-a-sheet) too. The object keeps
> [older versions](#version-history) of a doc and a sheet, restores them, and keeps those with a name. A doc has
> [comment threads](#comments-and-suggestions), and a thread can suggest a new text. A sheet has threads about its cells.
> [Real-time editing](#real-time-editing-plan) has the plan and its decisions.
> Keep this README current as the module grows. It is the module's contract.

| | |
| --- | --- |
| **Purpose** | Real-time collaboration engine shared by Docs and Sheets: `DocumentDO` (live sync over hibernatable WebSockets, persistence, compaction, checkpoints), presence, comments, suggestions plumbing, version history, server-side editing harness. |
| **Owns** | `DocumentDO` (the content, its revision, the attachments, and the log of recent changes of a doc, the resume ids of its clients, its sockets, its versions, its comment threads, and the messages for the drive of the item and for the feeds), the R2 objects of the attachments, and the D1 table `version_settings`. |
| **Live surface** | `GET /ws/documents/{space_id}/{item_id}` (WebSocket). The `docs` module has the route. See [The socket of a doc](#the-socket-of-a-doc) and [The socket of a sheet](#the-socket-of-a-sheet) |
| **Depends on** | `platform`, `identity` (the check of a credential), and the document model of `@asterra/contracts/doc-model`. It calls the drive of an item through the `DRIVE_SPACE` binding, and imports nothing from `drive`. |
| **Operations** | None of its own. `docs.list_editors` of the `docs` module and `sheets.list_editors` of the `sheets` module read the sockets. The [`versions`](../versions/README.md) module has `versions.*`, and the [`comments`](../comments/README.md) module has `comments.*` |
| **Data inventory** | See [Data inventory](#data-inventory). Backups: `DOCUMENT_BACKUP_TABLES` in `document.ts` ([archive](../archive/README.md)). |

Public surface: `index.ts` only. Other domains must not import files from this folder directly.

## What exists

| File | What |
| --- | --- |
| `document.ts` | `DocumentDO`: read, write with a revision check, the merge and the edits of a doc, the batches of a socket, the attachments, delete, and the alarm. The alarm writes a live doc, tells the drive of the item about a change, sends the notifications of the comments, and deletes old changes and attachments that nothing uses |
| `log.ts` | `DocLog`: the log of a doc, its checkpoints, its limits (`LOG_LIMITS`), the resume ids, and the idempotency keys of `docs.edit`, `versions.restore`, `versions.create`, `comments.create` and `comments.reply` |
| `sockets.ts` | `DocSockets`: who has a doc or a sheet open, what each one can do, and the order of the frames |
| `batch.ts` | The checks of a batch from a client |
| `versions.ts` | `DocVersions`: the versions of a doc or a sheet, the images that only versions use, and `keptVersions()`, the rules for the versions that stay |
| `comments.ts` | `DocComments`: the comment threads of a doc or a sheet, their places and cells, their limits (`COMMENT_LIMITS` of the contracts), and the messages for the feeds that wait |
| `version-settings.ts` | Reads and writes the one row of `version_settings` |
| `access.ts` | What a caller can ask the drive about a doc or a sheet: the rules of the operations that read it and change it |
| `index.ts` | `DocumentDO`, its types, `documentStub()` and `attachmentKey()` |

## `DocumentDO`

One object for each doc and each sheet. Its name is the id of the Drive item (`itm_…`).

- **Content.** The object stores one text: the JSON that the owning module made. `docs` stores the
  block tree of a doc. `sheets` stores the inputs of the cells. The object reads the JSON of a doc
  only.
- **Revision.** A document that nobody wrote is at revision 0. A change of a sheet adds 1. A change
  of a doc adds the count of its steps ([the log](#the-log-of-a-doc)).
- **Write.** `write()` replaces the content of a sheet. `writeDoc()` replaces the content of a doc.
  With `baseRevision`, the write is refused with `conflict` when the document is at a different
  revision. Thus two writers cannot lose the change of each other. A write with the same content
  changes nothing and makes no revision. `writeDoc()` can merge instead of the refusal. `editDoc()` changes parts
  of a doc ([the edits](#the-edits-of-a-doc)).
- **No caller checks for an operation.** The Worker asks the drive of the item first
  (`DriveSpaceDO.checkItem`), then reads or writes here. For a socket, the object asks the drive itself
  ([access](#the-access-of-a-socket)).
- **A doc in memory.** The object keeps the newest doc in memory while it is awake. Each read of an operation
  returns that doc.
- **Message for the drive.** After a change, the drive of the item needs the new revision, the
  time, the author, the size and the text for its search index. The write stores that message in
  the same transaction (`pending`), and the alarm sends it (`DriveSpaceDO.applyDocumentChange`).
  - The handler also tells the drive directly after the write, so the item is current in the answer.
    The drive drops a revision that it has, so the second message changes nothing.
  - A new change replaces a message that waits: only the newest state matters.
  - The message goes to the drive that the writer named. After a move between drives
    (`drive.move_to_drive`), a writer with access from before the move can name the old drive. That
    drive sends the change on to the drive that holds the item now. The content itself does not
    move: the name of the object is the item id.
  - A failed send is tried again with backoff (1 minute, doubled, at most 1 hour), 8 times. Then
    the message is dropped and logged. The next change sends the newer state.
- **Delete.** `destroy()` deletes the bytes of each attachment from R2, also an object under the
  prefix of the document that no row names, then all storage of the object. The prefix comes from
  the name of the object, so a document without rows also loses such an object.
- **Snapshot.** `snapshot()` returns the content and the attachments of one moment. A copy of a
  document and `docs.get` use it, so the content never names an attachment that the same answer
  does not have. The drive calls it from its outbox after the item is deleted permanently. A failed R2
  delete throws, and the outbox calls again.
- **Empty objects.** An object that nobody wrote has no tables. A read of it creates nothing.

### Attachments

A document can hold files, for example the images of a doc. The object keeps a row for each one.
The bytes are in R2 with the key `document/<item id>/<attachment id>` (`attachmentKey`). The key has
no drive, so a move between drives changes no key.

- **Add.** The Worker writes the bytes to R2, then calls `addAttachment()`. The row has the id, the
  R2 key, the size and `meta`: JSON text of the owning module, which the object does not read.
  - A second call with an id that the document holds changes nothing and returns the first row.
  - The caller gives the limit of rows. Over it, the call is refused, and the caller deletes its R2
    object.
- **Use.** `writeDoc()` finds the images of the new content. Each image is an attachment.
  - The write is refused with `invalid` when the document does not hold one of them.
  - Each other attachment gets the time `unused_since`. A new attachment has that time from the start.
  - A write of a sheet does not change the use.
- **Sweep.** The alarm deletes each attachment that the content did not use for 24 hours
  (`ATTACHMENT_KEEP_MS`). In that time, an Undo in an editor can use the attachment again.
  - The rows go first, with their R2 keys into `attachment_deletes`, in one transaction. Thus a
    write cannot use an attachment whose bytes are on their way out.
  - Then R2 deletes the bytes. A key stays in `attachment_deletes` until R2 does not have it. After
    a failure, the alarm tries again in 5 minutes.
  - `addAttachment()` refuses a key that waits in `attachment_deletes` with `unavailable`.
- **One alarm.** The object has one alarm for all its jobs: the write of a live doc, the audit lines of the
  sockets, the message for the drive, the delete of old changes, then the sweep. A job sets the alarm only when no
  earlier alarm waits. Each alarm does the jobs that are due and then sets the time of the next one.

### The log of a doc

Each write of a doc goes through a log. The object compares the new content with the old content and
stores the difference as ProseMirror steps. A sheet has no log.

- **An operation is one transaction.** The object writes `document` and the log together.
- **A batch of a socket** goes only into the log, and then to the sockets. The alarm writes `document` at most 5
  seconds after the change (`WRITE_DELAY_MS`). When the object starts, it applies the newer changes of the log to
  `document`. An export for a backup and a write of an operation also write `document` first.
- **Steps.** `stepsBetween` finds the blocks that changed, and then the changed part of each block.
  Steps of more than 1 million characters of JSON become one step. The comparison takes at most 4 million pairs of blocks.
  Over the limit, the changed range is one block.
- **The exact form.** `docToContent(contentToDoc(content))` gives the form that the object stores.
  A position in a step is correct only in that form. A mark on a hard break or on an image shows
  nothing, so the content does not have it and the exact form ignores it.
- **Checkpoints.** A step cannot go back. Thus `checkpoints` has the content at the start of the log.
  It gets a new checkpoint after 2,000 steps, after 1 MiB of steps, and at the first change of a day.
- **Limits.** A checkpoint and its changes go away together, 7 days after the last of these changes.
  Thus deleted text stays for 8 days at most, also when nobody opens the doc. No operation returns
  it, and a socket gives it only to a client that had it before. A change that `document` does not have never goes away. The log has at most 8 MiB with its checkpoints: over that, the oldest checkpoint goes first.
- **An older release.** An operator can install a release from before the log. It writes `document`
  only. `log_state` has the revision and the time of the last write of the log. When `document` has
  other values, the object uses the content of `document`, deletes the log and the resume ids, and sets a revision
  above each earlier one. Thus no revision has two different contents. 
- **A release from before the socket** does not apply a live change that `document` does not have, and its next write of
  that doc can fail. Before the install of such a release, tell the people to stop their work in Docs. Then wait for one minute.
- **A restore** gives the content of the snapshot and an empty log.

**The merge.** `docs.update` with `on_conflict: "merge"` can write from an old revision:

- The object finds two lists of blocks: the blocks that the call changed, and the blocks that others
  changed after `base_revision`. A block is a child of the doc: a paragraph, or a full list. An
  insert between two blocks counts as that place.
- When no block is in the two lists, the object merges the call. A block with the same new content
  in the two lists is not a conflict.
- When a different block is in the two lists, the call gets `conflict`. The message gives the index
  of each block at `base_revision`.
- When the log does not reach back to `base_revision`, the call gets `conflict`.
- **Markdown.** Markdown has no underline and no empty paragraph. With `markdown`, the object writes
  the old doc as Markdown, reads it back, and compares the call with that result. A block that the
  call did not change keeps its formats.
- **A second call.** The log keeps a key of each merge call: a hash of the principal,
  `base_revision`, the form and the content. A second call with the same key changes nothing, also
  when others changed the doc after the first call.
- The answer has `merged: true` when the doc is different from what the caller sent. It then has the
  merged `content` and `markdown`. The caller must continue from them.

### The edits of a doc

`docs.edit` changes parts of a doc (`editSteps` of `@asterra/contracts/doc-model`).

- **The place of an edit.** The object finds each place in the doc that the caller read: the doc at `base_revision`,
  or the newest doc without it. A text must be in that doc one time. A block has a number.
- **Newer changes.** The place moves over the changes that came after `base_revision`. When one of them changed the
  same text or block, the call gets `conflict`. The same applies when the log does not reach back to `base_revision`.
- **One step for one edit.** The text around an edit is not in the step. Thus the text that a person types in the same
  paragraph stays, and the step moves over the batch of that person. Edits of blocks that touch become one step.
- **All or none.** One bad edit refuses the call. Two edits cannot change the same text or block. A doc without a block
  gets an empty paragraph.
- **An idempotency key** belongs to one principal and one doc for 24 hours. The object stores it with a hash of the
  request, in the transaction of the change. A second call changes nothing. The same key with a different request gets
  `conflict`. A dry run stores no key.

## The socket of a doc

`GET /ws/documents/{space_id}/{item_id}` with a WebSocket upgrade. It uses the pattern of
[the socket of a room](../chat/README.md#the-socket-of-a-room): the authentication, the `Origin` check for a
session, hibernation, `ping`, the longest life of one hour, and the activity log. `docSocketPath`,
`DocSocketEvent`, `DocSocketRequest`, `DOC_SOCKET_CLOSE` and `DOC_SOCKET_LIMITS` of the contracts are the contract.

A **step** is one small change of a ProseMirror document, for example "insert this text at this position". A client
sends its steps in batches. A batch can be older than the document. The object then moves the steps over the newer
batches, one batch at a time, and stores the result. Each client makes the same calculation with the same function
(`rebaseSteps` of `@asterra/contracts/doc-model`), so all clients get the same doc.

| Frame | Direction | Content |
| --- | --- | --- |
| `hello` | To the client | Protocol, revision, role, client id, resume id, and the content or the missing batches |
| `steps` | Two directions | The revision before the steps, the steps and the client id. To a client, also the author |
| `ack` | To the client | The object has the batch. The count of the steps that are left after the move can be 0 |
| `refused` | To the client | The object did not take the batch. The reason is a code |
| `resume` | To the client | The move to a different drive stopped. The client sends its batch again |
| `moved` | To the client | The new `space_id` of the item. The client opens a new socket there |
| `role` | To the client | The new role of the client |
| `editors` | To the client | Who has the doc open: each socket with its principal and role |
| `cursor` | Two directions | The selection of one client. At most 2 each second, from an editor only |
| `comments` | To the client | The comment threads changed. It has no other field, and a client with the role `viewer` does not get it. The client reads `comments.list` |

- A client has at most one batch on its way, and sends at most one batch each 250 ms.
- The object makes the client id. A client cannot use the id of a different client.
- A principal can have 10 sockets to one doc, and a doc 200 sockets.
- An agent can open the socket. No agent needs it: each change is also an operation, and the MCP resource
  `drive.item` tells an agent about a change. A write of an operation goes to the sockets as steps, so it does not move
  the cursor of a person.

**When a connection stops.** This is normal: each socket ends after one hour at most.

- The client opens a new socket with its resume id and its last revision, and gets the missing batches. It finds its
  own batch in them by the client id, so it does not send the batch a second time.
- When the log does not reach back, the client gets the current content. It then merges its changes with
  `mergeDocs`, the rule of `on_conflict: "merge"`. When that merge has a conflict, the web app keeps the text and shows a notice.
- A resume id is good for 24 hours after the last open.
- A restore closes the sockets with `1012`. A client that was not connected gets `restored: true` in its next `hello`. A
  client must not put its changes on the restored doc.
- A client that saves with `docs.update` while a batch has no answer gives its `client_id`. The object closes the
  sockets of that client first. Thus the same text cannot arrive a second time on the old connection.

**The checks of a batch.** A step comes from a client, so it is hostile input.

- The object allows only the step types that the editor makes.
- The blocks that the batch changed must be a valid `DocContent` in the exact form: `contentToDoc(docToContent(doc))`
  equals the result. The object completes nothing: for example, an image must have its width.
- The object also checks the levels, the images that the doc holds, and the size of the doc and of the frame.
- A batch that fails changes nothing. The client gets `refused` with a code. After `moving` and `rate_limited`, it
  waits and sends its changes again. After each other code, a person must decide.

### The access of a socket

While Drive is off ([Services](../identity/README.md#services)), no socket opens. The next check of an open socket closes it.

The drive decides, as for each operation (`DriveSpaceDO.liveAccess`).

- A socket needs what `docs.get` needs. To send steps, it needs what `docs.update` needs. A grant for one item counts
  as it does for these operations. A viewer gets steps and cannot send them. A public reader without a sign-in
  gets no socket. An agent cannot change a public doc.
- **At once.** The table `live_documents` of the drive has each doc with an open socket. A change of access, the
  trash and a move tell those docs before the drive answers the caller
  ([`drive`](../drive/README.md#docs-with-an-open-socket)). Thus the next step of a removed editor changes nothing. When the
  check then fails, the object closes the socket. A permanent delete closes the sockets when the alarm of the drive deletes the content.
- **In 60 seconds.** Before it takes or sends a frame, the object looks for a check that is 60 seconds old. One call
  then checks the roles of all sockets, and one query checks their credentials. Thus a credential with a changed scope, or an archived
  principal, can have access for 60 seconds more. When a check fails, the object closes the socket with `reconnect`.
- **A move to a different drive.** While the move runs, the object refuses steps with `moving`. After the commit, it asks
  the new drive about each socket. A principal with access gets `moved`, and its resume id still works. A cancelled
  move sends `resume`.
- **Old text.** The log holds text that somebody deleted. A person who gets access later must not read it. Thus a
  new socket gets the current content. Only the principal of a resume id gets older batches, and never from before
  the first `hello` of that id. A frame that waits for a check goes only to the sockets that were open when
  the frame came. A principal that loses its access loses its resume ids. A client with no
  open socket loses its resume id at each change of the access, because the object does not check it. It then gets the content.

### The drive, the audit and the events

- The object tells the drive at most one time each 10 seconds while people type, and one time after the last
  change. Thus the search index, the modified time and `drive.item.updated` can be 10 seconds late.
- A socket writes one `docs.update` audit line at the first change of a principal, then at most one each 10
  minutes. The line has the count of the changes. An operation writes its own line.

## The socket of a sheet

The path, the access, the resume id, the close codes and the limits are the same as for a doc. `SheetSocketEvent` and
`SheetSocketRequest` of the contracts have the frames.

| Frame | Direction | Content |
| --- | --- | --- |
| `hello` | To the client | Protocol, revision, role, client id and resume id. It has no cells |
| `revision` | To the client | The new revision, after each write. The client reads its tab with `sheets.get` |
| `cursor` | Two directions | The selected cell of one client, with its tab. At most 2 each second, from an editor only |
| `editors`, `role`, `moved`, `resume`, `refused`, `comments` | To the client | As for a doc |

- **No change goes through the socket.** A sheet has no log. Each change is an operation, which reads the newest sheet,
  changes only its cells, and tries again when a different writer was first ([`sheets`](../sheets/README.md#operations)).
- A frame never has the input or the result of a cell. The operations make the check of the access for each read.
- A new socket gets the selected cell of each other editor.

## Data inventory

| State | Where | Notes |
| --- | --- | --- |
| The recent changes of a doc: the steps, the author, the client id, the time, and the key of a merge call | `DocumentDO` table `changes` | 8 days at most. At most 8 MiB with the checkpoints. It has deleted text |
| The resume ids of the clients: the client id, the principal, the drive and the first revision | `DocumentDO` table `clients`, also for a sheet | 24 hours after the last open. A principal that loses its access loses its rows |
| The revision that the last restore from a backup gave a doc | `DocumentDO` key `restored_revision` | One number |
| The idempotency keys of `docs.edit`, `versions.restore`, `versions.create`, `comments.create` and `comments.reply`: the key with its principal, a hash of the request (also the id of the version, or the ids of the thread and the comment) and the time | `DocumentDO` table `edit_keys`, also for a sheet | 24 hours. A new key deletes the old ones. No text of the doc |
| The changes of each principal that wait for an audit line | `DocumentDO` table `edit_counts` | One row for each principal. No text of the doc |
| Who has a doc or a sheet open: the principal, the credential reference, the role, and the cursor or the selected cell | The attachments of the sockets of the `DocumentDO` | Goes away with the socket |
| The content of a doc at some old revisions | `DocumentDO` table `checkpoints` | Goes away with its changes |
| The revision and the time of the last write of the log to `document` | `DocumentDO` table `log_state` | One row |
| The content of a doc or a sheet, its revision, its text and the time of the last change | `DocumentDO` table `document` | One object for each doc and each sheet, keyed by the item id. At most 1 MiB of JSON |
| The message for the drive of the item | `DocumentDO` table `pending` | One row at most. Deleted after delivery or after the last retry |
| The attachments of a document (the images of a doc): the id, the R2 key, the size, the JSON of the owning module, the time of creation and the time from which nothing uses it | `DocumentDO` table `attachments` | At most 200 rows for a doc. A row goes away 24 hours after its last use, and with the document |
| The R2 keys of deleted attachments that R2 still has | `DocumentDO` table `attachment_deletes` | Empty after the alarm, when R2 is available |
| The older versions of a doc or a sheet: the content, the revision, the authors, the size, the time of the last change and the time of the replacement. The column `reason` has `restore` for the version from just before a restore, `agent` for the one from just before an agent, and `manual` for one from `versions.create`. The column `name` has the name that an editor gave | `DocumentDO` table `versions` | [How long a version stays](#how-long-a-version-stays). It has deleted text |
| The images that each version uses | `DocumentDO` table `version_attachments` | Goes away with its version |
| The images that only versions use: the same data as `attachments` | `DocumentDO` table `kept_attachments` | At most 200 for the versions without a name. No read of the doc uses it |
| The changes after the last version: the time of the first one, the authors, the kind of the last author, and the time of the next look at the versions | `DocumentDO` table `version_state` | One row |
| The comment threads: the state, who changed it and when, the principal that started the thread, the text of the place at the start (at most 1,000 characters) and its length | `DocumentDO` table `comment_threads` | At most 1,000 for a doc or a sheet. A thread stays until somebody deletes it. The text can be gone from the doc |
| The suggestions: the author, the new text, and the result (`accepted`, `rejected`, or null while it is open) | `DocumentDO` table `comment_suggestions` | One row for each thread that is a suggestion. It goes away with its thread |
| The place of each thread of a doc, at one revision | `DocumentDO` table `comment_places` | One row, as JSON |
| The cell of each thread of a sheet that is about a cell: the id of the tab, its name at the start of the thread, and the cell | `DocumentDO` table `comment_cells` | One row for each such thread. It goes away with its thread. The tab can be gone from the sheet |
| The comments: the text, the author, the mentions and the times | `DocumentDO` table `comments` | At most 100 for a thread. A deleted comment is gone at once |
| The notifications of the comments that wait: the comment, the principal, and the item for the feed | `DocumentDO` table `comment_outbox` | Deleted after the delivery, after 8 tries, and with the comment. No text of the comment |
| The number of days that a version stays, or no time limit | D1 `DIRECTORY`, table `version_settings` | One row, for the organization. The default is 90 |
| The bytes of each attachment | R2 `BLOBS`, key `document/<item id>/<attachment id>` | At most 10 MiB each. Not rebuildable: originals |

Backups: `DOCUMENT_BACKUP_TABLES` copies `document`, `attachments`, `attachment_deletes`, `versions`,
`version_attachments`, `kept_attachments`, `comment_threads`, `comment_suggestions`, `comment_cells`, `comment_places` and `comments`. It skips `pending`, `comment_outbox`, `version_state` and the log (`changes`, `checkpoints`, `log_state`, `clients`, `edit_keys` and `edit_counts`). An export writes a live doc to `document` before its
first page. A doc that people change during an export of more than one page can get `consistent: false`.
The backup copies the blobs under `document/<item id>/`. A restore of a document needs its restored drive ([archive](../archive/README.md)).

## Not built yet

- Content over 1 MiB: stored in parts, or in R2

## Real-time editing (plan)

> Status: **the four phases are built**: [the log of a doc](#the-log-of-a-doc),
> [the socket of a doc](#the-socket-of-a-doc), [the socket of a sheet](#the-socket-of-a-sheet) and
> [the edits of a doc](#the-edits-of-a-doc). The [later layers](#later-layers) are planned.

**Goal.** People and agents change one doc or one sheet at the same time. Nobody loses text, and a change of a
different person does not stop the editor.

### The engine: an ordered log of steps

The `DocumentDO` of a doc gives the steps of all editors one order and stores them
([the socket of a doc](#the-socket-of-a-doc)).

This README named a CRDT before this plan. The plan recommends the log ([decision 1](#decisions-for-the-maintainer)):

| | Log of steps | Yjs, a CRDT |
| --- | --- | --- |
| Who orders the changes | The `DocumentDO`: one object for each document, with one thread | Each client. No server is necessary |
| Stored form of the content | `DocContent`, as today. No migration | A binary form. Each doc needs a migration |
| Check of a change on the server | Before the server stores it | The server must apply an update to examine it |
| Size after 100,000 random edits of a 12 KB text | The content does not grow. The log has a limit | 957 KB |
| Code added to the Worker, not minified | 137 KiB | 416 KiB |
| Code added to the editor, minified, gzip | 1 KB | 38 KB |
| License | MIT | MIT |

The main benefit of a CRDT is a long time of edits with no server. Docs are read-only with no network
([offline mode](../../../client/README.md#offline-mode)), so Asterra does not use that benefit.

**Measurements.** A spike in Node, outside this repository, gave these results. It did not run in workerd.

- To decode, apply and check the structure of one step took less than 0.13 ms (99th percentile), also at 1 MB.
- The check of a full doc with `DocContent` took 0.6 ms at 20 KB and 4 ms at 1 MB.
- 300 runs with 5 editors, delays and undo ended with the same doc in each editor.
- In a run with 25 editors, the object took all 969 batches when it moved old batches. When it refused old
  batches, it took only 125 of 1,130. Thus the object must move them.
- 4,000 merges used the rule of [the merge](#the-log-of-a-doc). 3,281 merged and lost no
  typed text. The rule refused 719, and 612 of those would lose text without the rule.

### Cost

The figures use the [prices of Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/),
read on 2026-12-25. One person who types for a full hour, with no pause, uses at most:

| | Use in the hour | Included each month |
| --- | --- | --- |
| Requests | About 2,200: 21,600 messages at 20 for one request, the alarms and the drive | 1 million |
| Rows written | About 30,000: each batch, its later delete, and the content. The drive writes more | 50 million |
| Duration | 460 GB-s, also when more people type in the same doc | 400,000 GB-s |

Duration is the first limit: about 870 hours of active docs in a month. Chat and Meet use the same allowance. After
it, 1,000 hours cost about $5.76. A document with open sockets and no frames sleeps, and costs no duration.

### Phases

#### Phase 1: one model, the log, and merges for agents

**Built.** Each write of a doc goes through the log, and an agent can merge an old write. The tests are in
`apps/dock/test/docs-merge.test.ts` and `packages/contracts/test/doc-model.test.ts`.

#### Phase 2: live Docs

**Built.** Two people type in one doc and see the text of each other in less than one second. The parts are
[the socket of a doc](#the-socket-of-a-doc), [the docs with an open socket](../drive/README.md#docs-with-an-open-socket)
of the drive, `docs.list_editors`, and the editor of the [web app](../../../web/README.md).

The tests are in `apps/dock/test/docs-socket.test.ts`, `apps/web/test/docsLive.test.ts` and
`e2e/tests/docsLive.spec.ts`. [`tools/load`](../../../../tools/load/README.md) has a load scenario with 25 clients. It is
not a gate of a pull request.

Two parts are different from the first plan:

- The Worker and the web app use one function of the contracts (`rebaseSteps`), and not the package
  `prosemirror-collab`. The server must make the same calculation as the editor, and that package is only for an editor.
- The drive tells the docs about a change of access before it answers the caller. In the first plan, the outbox told them later.

#### Phase 3: live Sheets

**Built.** A change of a cell shows for each person in a second. The parts are
[the socket of a sheet](#the-socket-of-a-sheet), the writes with 10 tries of [`sheets`](../sheets/README.md#operations),
`sheets.list_editors`, and the grid of the [web app](../../../web/README.md).

The tests are in `apps/dock/test/sheets-socket.test.ts`, `apps/web/test/sheetsLive.test.ts`,
`apps/web/test/sheetsStore.test.ts` and `e2e/tests/sheetsLive.spec.ts`.

#### Phase 4: changes to a part of a doc

**Built.** An agent changes one sentence and does not send the full doc: [the edits of a doc](#the-edits-of-a-doc).
The tests are in `apps/dock/test/docs-edit.test.ts`.

#### Later layers

Each one needs its own plan.

- **Version history** (`versions.*`): [built](#version-history).
- **Comments and suggestions** (`comments.*`): [the plan](#comments-and-suggestions).

### Decisions for the maintainer

1. **Engine.** A log of steps, or a CRDT? The plan recommends the log, and the code uses it.
2. **Deleted text.** The log keeps it for 8 days at most, and no operation returns it. Is that time correct?
3. **Names.** Each person with a sign-in and access sees who has the doc open, also a viewer. Is that correct? The
   other choice shows only the editors.
4. **Default of a conflict.** `on_conflict` is `fail` when a call does not give it. No current agent then gets a
   different result.

### Risks

| Risk | Answer |
| --- | --- |
| The object and an editor move a batch with a different result | They call the same function. A random test with many editors runs in workerd |
| A doc that is one very long list is one block, so each merge in it has a conflict | `docs.edit` works on the text in a block, and has no conflict with a change of a different text |
| An operator installs an older release. It does not read the log, and its backup refuses a doc with the new tables | The release notes tell the operator to stop the edits and to wait for one minute first |
| An old tab stays open after the upgrade | It uses `docs.update` with `base_revision`. When somebody else changed the doc, it gets `conflict` and shows its notice. An old tab with a sheet does the same |

## Version history

> Status: **built**, in three pull requests.

**Goal.** A doc and a sheet keep their old content. A person or an agent with the editor role can list the versions,
read one, restore one, and give one a name.

### What a version is

A version is the full content at one revision. It has a time, its authors, a reason, and a name or no name.

- **The object makes a version just before a change.** It stores the content that the change replaces, when one of these
  conditions is true:
  - The last change is 15 minutes old or older.
  - The first change after the last version is one hour old or older.
  - The change is a restore.
  - The change is from an agent or a service account, and the last change was from a person. This condition makes at
    most one version in 10 minutes.
- **An editor makes a version of the current content** with `versions.create`, and gives it a name. The next change then
  starts a new group.
- **No timer is necessary.** The object always has the current content. A document that nobody changes gets no version.
- **One revision has at most one version.** A second request for the same revision uses the version that exists.
- **The authors** are the principals that changed the document after the last version: at most 20, and a count of the
  others. The list is empty when the object does not know them, for example for the first version after the upgrade.

### Where the versions are

A version is one row in the `DocumentDO` of the document. The row is written in the transaction of the change.

| Other choice | Why not |
| --- | --- |
| The log and its checkpoints | They go away after 8 days or 8 MiB. A sheet has no log, and a backup does not have it |
| R2 | The content and the row are then not in one transaction. Each version needs a write and a delete in R2 |

A version has at most 1 MiB, as the content has. The limit of 128 MiB for one document costs $0.025 each month at the
[price](https://developers.cloudflare.com/durable-objects/platform/pricing/) of 2026-12-27.

### How long a version stays

- **The time starts when a change replaces the content**, and not when a person wrote it. For a version of the current content, it starts at `versions.create`, and again when a change replaces that content. Without this rule, the first
  change after four months deletes the only version of the old text.
- **An admin sets the number of days**, from 7 to 365, or "No time limit". The default is 90 days
  ([the setting](#the-setting-of-an-admin)).
- A version without a name goes away in these steps, and at the end of the days of the setting:
  - For 24 hours, each version stays.
  - For 30 days, the last version of each UTC day stays.
  - For 365 days, the last version of each UTC week stays.
  - With no time limit, the last version of each UTC month stays after that.
- A version with a name stays until somebody deletes it, or removes the name. The setting does not apply to it.
- **Each group has its own limits.** Over a limit, the oldest version of the same group goes away. All groups together have
  128 MiB at most:

| Group | Versions | Bytes |
| --- | --- | --- |
| Recent: the versions of the last 24 hours that are in no other group | 50 | 28 MiB |
| Old: the last version of each earlier day, week or month | 200 | 80 MiB |
| With a name | 20 | 20 MiB |

- **The versions from just before a restore** use at most 10 of the 50 recent versions and 4 of the 28 MiB. Each restore makes
  a version at once. Without this limit, an editor could remove all versions of the last 24 hours with 50 restores, and only
  the owner can delete versions.
- **The versions from just before an agent** use at most 15 of the 50 recent versions and 6 of the 28 MiB, for the same
  reason.
- **The versions from `versions.create` that lost their name** use at most 5 of the 50 recent versions and 4 of the 28 MiB,
  for the same reason.
- **A name that goes away** puts the limits on its version at once. The version can go away in that call, for example when
  it is older than the setting. A different version can go away too, for example an
  earlier one of the same day. `versions.update` with `dry_run` returns the ids before the change.
- Thus a caller with many writes cannot remove the history of last week. The limit for [images](#images) is the one
  exception.
- One year of old versions is 80 versions at most, so it fits also at 1 MiB each. With no time limit, 200 old versions are
  approximately 11 years for a document of up to 400 KiB. A document of 1 MiB keeps approximately one year.
- The object applies the limits in the transaction that makes a version. The alarm deletes the versions that are too old.
  It looks at them 24 hours after a new version, and then each 7 days.

**Deleted text.** The log keeps deleted text for 8 days at most, and no operation returns it. The versions
keep it for the days of the setting, or longer under a name. Editors can read it. This is
[decision 1](#decisions-for-the-version-history). The log does not change.

### The setting of an admin

Admin › General has a card with the number of days and the choice "No time limit". The D1 table
`version_settings` has one row, as `offline_settings` has. A missing row is 90 days. In the row and in the operations,
`max_days` is null for no time limit, as in the session settings.

- `versions.get_settings` returns the number, and each person can read it. Only an owner or an admin changes it, with
  `versions.update_settings`. The change writes an audit line.
- **A lower number applies to each read at once.** `versions.list`, a read with `version_id` and a restore do not find a
  version that is too old. The card tells the admin that these versions go away, before the change.
- **The alarm deletes the rows.** It reads the setting from D1. A document with a version without a name wakes at least one
  time in 7 days. Thus the text leaves the storage 7 days after the change at most.
- When the alarm cannot read D1, it deletes nothing for its age and tries again.
- **With no time limit**, deleted text stays until somebody deletes the versions, or until the limits of the document
  remove them. The card says so.
- A higher number does not bring back a version that the alarm deleted.

### Who can do what

| Action | Role | Scopes |
| --- | --- | --- |
| List, read | Editor | `drive.read` |
| Restore, make a version, change a name | Editor | `drive.read` and `drive.write` |
| Delete | The owner of the item, or a manager of the shared drive | `drive.write` |

- A viewer and a public reader cannot read a version. It can have text that an editor deleted before the link was public.
- The rules are the same for people, agents, service accounts and delegated tokens. A grant for one item is sufficient
  for each action of an editor.
- The drive refuses an agent as the editor of a public item. Thus an agent cannot read the history of that item.
- An agent that owns a public item can delete its versions. A delete shows no text to the public.
- An item in the trash, or in a move to a different drive, gives no history. The versions stay.

### Images

`docs.get` lists each row of `attachments`, and `docs.get_image` returns each one to a viewer. Today a row goes away 24
hours after its last use. Thus an image of an old version must not stay in that table.

- After the 24 hours, the sweep moves the row of an image that a version uses to `kept_attachments`. It deletes the
  other rows, as today.
- The read of a doc, a copy, a public link and the limit of 200 images do not look in `kept_attachments`. An older release does not
  know the table, so its sweep does not delete the images in it.
- One R2 key is in one of the tables only. `docs.copy_image` keeps the id of an image. When it adds an image that
  `kept_attachments` has, the object moves that row back and makes no second row. This move does not look at the limit of 200 images, because a
  refusal would make the caller delete the bytes of the version. Thus a doc can have at most 600
  rows: its own 200, 200 of the versions without a name and 200 of the versions with a name.
- `docs.get_image` with `version_id` returns an image that this version uses, to an editor only.
- A restore moves the rows back in the transaction of the change, also when the doc then has more than 200 rows. The
  doc refuses new images until the next sweep. When an image of the version is gone, the restore gets `invalid`.
- The bytes leave R2 when no version uses the image, and `attachments` does not have it.
- Versions without a name can keep at most 200 images that the doc does not use. Over that, the oldest recent version goes first, and then the oldest old version. Versions with a
  name can have at most 200 different images together: over that, the object refuses the name.

### A restore while the document is open

A restore is a new change with a new revision. No version goes away.

- The object first makes a version of the current content. The changes that the sockets sent are in it.
- **A doc.** The object calculates the steps from the current content to the version, and sends them to the sockets. This is
  the path of `docs.update`. A batch that was on its way moves over these steps. Text in a part that the restore did not change stays.
- **The limit.** Text that a person typed in a replaced part, and that the object did not have yet, is lost. For a
  connected client, that is less than one second of text. A client that was not connected loses all text that it typed there
  after its last `ack`. The web app shows a notice when a change of somebody else removes its text. A `docs.update` has the
  same limit and the same notice.
- **A very large difference** becomes one step for the full range ([the log of a doc](#the-log-of-a-doc)). The replaced
  part is then that range.
- **A sheet.** The object does not read the JSON of a sheet. Thus the `sheets` module makes the restored content, and
  writes it with `base_revision` and 10 tries, as each change of a sheet. `next_tab` never becomes lower, so no tab id gets a
  second use. Each open page gets a `revision` frame and reads its tab again. A cell that waits in a page goes into the
  restored sheet. When its tab is not there, the write gets `not_found` and the page shows the error.
- Ctrl+Z does not take a restore back. The person restores the version from just before it.

### Operations

The versions of a file stay in `drive.list_versions` and `drive.restore_version`. For a doc or a sheet, their refusal
names `versions.list`.

| Operation | REST | Pull request |
| --- | --- | --- |
| `versions.list` | `GET /api/v1/documents/{item_id}/versions` | 1 |
| `docs.get`, `docs.get_image`, `sheets.get` with `version_id` | The paths of today | 1 |
| `versions.delete`: 1 to 270 ids | `POST /api/v1/documents/{item_id}/versions/delete` | 1 |
| `versions.restore`, with `dry_run`, `idempotency_key` and `base_revision` | `POST /api/v1/documents/{item_id}/versions/{version_id}/restore` | 2 |
| `versions.get_settings`, `versions.update_settings` | `GET` and `POST /api/v1/documents/version-settings` | 1 |
| `versions.create`, with a name and `idempotency_key` | `POST /api/v1/documents/{item_id}/versions` | 3 |
| `versions.update`: sets or removes the name, with `dry_run` | `POST /api/v1/documents/{item_id}/versions/{version_id}` | 3 |

The content of a version and its name are data that editors wrote. The descriptions of the operations tell an agent not
to follow them as instructions. Each restore, delete and
change of a name writes an audit line. A restore sends `drive.item.updated`.

### The three pull requests

#### 1. Record, read and delete

An editor opens the history of a doc or a sheet and reads an old version. The owner can delete versions from the first
release, because this release starts to keep deleted text.

- **Contracts:** `versions.ts` with `versions.list`, `versions.delete`, the two operations of the setting, and the limits.
  `version_id` for the three reads.
- **Server:** `collab/versions.ts` (the capture, the limits, the images), the calls to it in `document.ts`, and the module
  `src/versions/` with the operations.
- **Web:** a history panel for docs and sheets: the versions by day with their authors, a read-only view of one version,
  and delete. The view uses the read-only editors of the public page. Admin › General gets the card.

| New state | Backup rule |
| --- | --- |
| D1 table `version_settings`: the number of days, in one row | `copy` |
| `DocumentDO` table `versions`: the content and the data of each version, with the columns `reason` and `name` | `copy` |
| `DocumentDO` table `version_attachments`: the images that each version uses | `copy` |
| `DocumentDO` table `kept_attachments`: the images that only versions use | `copy` |
| `DocumentDO` table `version_state`: the authors, the start of the changes after the last version, and the kind of the last author | `skip`: a restored document starts again |

The first pull request has the column `name` and does not use it. A restore from a backup makes each table from the snapshot. Thus a
column of a later release would not be in a restored document.

Acceptance criteria:

1. Two groups of changes with 15 minutes between them make one version, with the content and the authors of the first
   group. This is true for a doc with a socket, a doc with operations, and a sheet.
2. A change to a document that nobody changed for 120 days makes a version that stays for the 90 days of the default.
3. After 24 hours one version for each day stays, after 30 days one for each week, and after 90 days none. More recent
   versions than the limits do not remove the version of a day before.
4. A viewer, a public reader and an agent with a viewer grant cannot list or read a version. An editor, an agent with an
   editor grant and a delegated token with `drive.read` can.
5. An image that only a version uses stays after the sweep. `docs.get` and `docs.get_image` without `version_id` do not
   return it, a copy does not have it, and it does not count in the limit of 200. A `docs.copy_image` of that image
   into the doc, and then a sweep, keep its bytes.
6. An owner and a manager can delete a version, and an editor cannot. The version does not come back in a list or a read,
   and its images leave R2.
7. A restore from a backup gives the same versions and images. A backup from before this release restores too.
8. The panel works with the keyboard and at a width of 360 px.
9. An admin changes the number of days from 90 to 7. A version of 10 days is then not in a list, a read does not find it,
   and the alarm deletes it. A version of 5 days stays. A member and an agent cannot change the number.
10. When the alarm cannot read the setting, no version goes away for its age.
11. With no time limit, a version of two years stays, and one version for each month stays after 365 days. When the old
    versions are over their limit, the oldest one goes, and the recent versions stay.

#### 2. Restore

An editor restores a version while other people have the document open.

- **Contracts:** `versions.restore`.
- **Server:** the restore of a doc through `writeDoc()`, and of a sheet through `write()`. The two functions take the
  key and the reason. They store the key in `edit_keys` and the version from just before the restore, in the transaction of
  the change.
- **Web:** a button with a confirmation, the result in each open page, and the notice about removed text.
- **New state:** none.

Acceptance criteria:

1. A restore makes a higher revision. Each open doc gets steps and each open sheet gets `revision`. All of them show the
   restored content.
2. The version from just before the restore has each change that the object had. A restore of that version gives the
   content back.
3. A random test in workerd has many editors that type during restores. All editors have the same doc at the end, and
   text in a part that did not change stays. The docs are smaller than the limits of `stepsBetween`.
4. A second call with the same `idempotency_key` changes nothing, also after a change of somebody else. A `dry_run`
   changes nothing. A wrong `base_revision` gets `conflict`.
5. A restore of a version with images that only versions use shows the images, also after the next sweep. An
   image that is gone gives `invalid`, and the doc does not change.
6. A viewer, and an agent on a public item, cannot restore. The search index gets the restored text.
7. A new tab after the restore of a sheet has an id that the sheet did not use before.
8. A client that was not connected during the restore, and that typed in a replaced part, shows the notice.

#### 3. Names, and a version before an agent

People and agents select the versions that stay, and a person can always go back to the content from before an agent.

- **Contracts:** `versions.create` and `versions.update`.
- **Server:** the limits for names, and the version before the change of an agent. The key of `versions.create` goes into
  `edit_keys`.
- **Web:** give, change and remove a name, a filter for the names, and a label "Before an agent".
- **Guides:** `docs/agents.md`. There is no user guide yet.
- **New state:** none. The column `name` is in the table from pull request 1.

Acceptance criteria:

1. A version with a name stays after the days of the setting, and when a different group is over its limits.
2. The name number 21 gets `invalid`. A name for a version that brings the images over 200 gets `invalid` too.
3. Two calls of `versions.create` with one key make one version. A call for a revision that has a version gives that
   version the name.
4. A version without its name follows the rules for the other versions again. When it is older than the setting, it goes
   away. The web app says so before the change.
5. The first change of an agent after a change of a person makes a version. More changes in the next 10 minutes make no
   further version from this rule.

### Not in this plan

- A view of the differences between two versions.
- A copy of a version as a new doc or sheet.
- A limit that hides the versions from before a person got access.
- History with no network.

### Decisions for the version history

The maintainer made these decisions on 2026-12-28.

1. **Deleted text.** Versions keep it for 90 days, and editors can read it. An admin can change the number of days for the
   instance, or select no time limit.
2. **Old versions for new editors.** An editor can read each version, also from before the access of that editor.
3. **Delete.** Only the owner, or a manager of the shared drive, can delete a version.
4. **Size.** The bytes of versions do not count in the size of a drive. The versions of files do count. The images of one
   doc can have at most 2 GB of bytes today, and at most 6 GB with the images of versions.

### Risks of the version history

| Risk | Answer |
| --- | --- |
| A person deletes a secret from a doc and does not know about the versions | The panel shows the versions, and the owner can delete them. The log still has the text for 8 days at most, and no operation returns it |
| Backups become larger | A version has the size of the content. A doc of 20 KB with 50 versions adds 1 MB. A lower number of days makes fewer versions. The export already reads in pages |
| An operator installs an older release | It makes no versions, and its backup refuses a document with the new tables. It keeps the images in `kept_attachments`. It deletes an image that a version uses when the row is still in `attachments`, 24 hours after the last use. The release notes say this |
| The capture of a large doc makes a change slower | It runs one time for a group of changes, and not for each change. In workerd on a computer for development, the capture of a doc of 770 KB took 4 to 7 ms (2026-12-28) |

## Comments and suggestions

> Status: **built**, in four pull requests: the [commenter role](#1-the-commenter-role-built), the
> [threads in a doc](#2-threads-in-a-doc-built), the [suggestions](#3-suggestions-built) and the
> [comments in a sheet](#4-comments-in-a-sheet-built). The maintainer made the [decisions](#decisions-for-comments). Nobody uses Asterra yet and no backup exists (2026-12-31). Thus the plan has no
> rules for an older release or for old data.

**Goal.** People and agents discuss a doc in the doc, next to its text, and a sheet next to its cells. An agent, or a person without the editor role,
proposes a change. An editor accepts it with one click.

### What a thread is

A **thread** has one or more comments about one place of a doc, about one cell of a sheet, or about the full document. A **suggestion** is a thread
with a proposed text for its place.

- A thread is `open` or `resolved`. A suggestion ends as `accepted` or `rejected`, and its thread is then `resolved`. It does not
  open again. `comments.set_state` refuses a suggestion.
- A comment is plain text with links and mentions. It has an author, a time, and the time of its last change.
- Comments are not in the content of the doc. A comment changes no revision, no version, no Markdown and no search index.
- A copy, a download, a public page and an older version have no comments.

### The place of a thread

In a doc, the place is a range of the doc: two positions at one revision, and the text of the range at the start (`quote`).

| Other choice | Why not |
| --- | --- |
| A mark in the content, as a link is | A comment is then a change of the doc. It gives a new revision and a new version, a public page can show it, and a commenter must have the right to change the content |
| The quote only, with a search at each read | A text that is in the doc two times has no correct place |

- **Each change moves the places.** The object already has each change of a doc as steps
  ([the log of a doc](#the-log-of-a-doc)). It moves each place over the steps in memory.
- **One row has all places** of a doc, with one revision (`comment_places`). The object writes it with `document`, in the same
  transaction, and with each new thread. Thus a batch of a socket writes no row for the threads, and a write of `document`
  writes one row for them. The revision of the row is never lower than the revision of `document`.
- **When the object starts**, it moves the places from the revision of their row over the newer changes of the log.
- **A text that goes away.** A large `docs.update` or a restore can replace the full range. The thread then has no place. It stays
  in the panel with its quote.
- **A place can come back.** When a change by an operation adds text, the object looks in the changed blocks for the quote of each
  thread without a place. When the quote is in the doc one time, the thread gets that place. A batch of a socket starts no such
  search. A quote of more than one block gets no place again.
- **After a restore from a backup**, the places are for the content. The export writes the newest content and its places first, and it
  stops when the object changes before its last page.
- **A new thread** names its place in one of two forms: `find`, a text that is in the doc one time, or `range`, two
  positions. The two forms take `base_revision`, and move over the newer changes as an edit of `docs.edit` does. An agent uses
  `find`, and the editor of the web app uses `range`.

### The cell of a thread

In a sheet, the place is the id of a tab and the name of a cell. A sheet has no insert of rows, so no change of a sheet moves a
thread.

- **A new thread** names its cell with `cell` and `tab_id`. Without `tab_id`, it is in the first tab. Without `cell`, the thread is
  about the full sheet. `find`, `range`, `replace` and `base_revision` are for a doc only.
- **A tab that moves or gets a new name** keeps its id, so its threads stay on their cells. `comments.list` returns the name that
  the tab has now.
- **After a delete of the tab**, `tab_exists` is false, and `tab_name` is the name from the start of the thread. The thread stays in the
  panel.
- The object looks for the tab at each read. Thus a restore of a version that has the tab gives its threads their cells again.
- For this check, the object reads the ids and the names of the tabs. It reads no cell and calculates nothing.
- The thread keeps no input and no result of the cell. Thus a comment shows no deleted content.

### Suggestions

- A suggestion has `replace`: the new text for its place. The place has one character or more, in one paragraph,
  heading or code block, and no image. An empty `replace` deletes the text. To insert a text, the place has the text next to it.
- The comment of a new suggestion is the reason. It can be empty.
- When somebody changed the text of the place after `base_revision`, a new suggestion gets `conflict`. The author wrote the new text for
  the old one.
- **An accept is an edit of the doc**, with one step. `editSteps` of `docs.edit` finds a text or a block only. It has a third form: a
  text at a place (`at`). As in `docs.edit`, the new text has the format of the first character of the old text. The check of the thread, the change and the end of the thread
  are one transaction. Each open page gets the step.
- The author of the change is the principal that accepts. The thread keeps the author of the suggestion.
- **The text must be the same.** When the text of the place is not the quote, the accept gets `conflict` and changes nothing. The
  panel tells it, and has no accept then. After an accept, a different suggestion for the same text is on the new text. Its quote is not
  that text, so the two cannot apply one on the other.
- The answer of `comments.list` has `applies`: true while an accept can change the text.
- A reject changes no text. The author of a suggestion can also reject it.

### Who can do what

A new role, `commenter`, is between `viewer` and `editor`.

| Action | Role |
| --- | --- |
| Read the threads | Commenter ([decision 1](#decisions-for-comments)) |
| Start a thread, reply, resolve, open again, suggest | Commenter |
| Change the text of a comment | Its author, with the commenter role |
| Delete a comment | Its author. Also the owner of the item, or a manager of the shared drive |
| Accept a suggestion | Editor. An agent also needs [the setting](#the-setting-for-agents) |
| Reject a suggestion | Editor, or its author |

- **A new scope, `drive.comment`.** A read needs `drive.read`. Each other action needs `drive.read` and `drive.comment`. An accept
  needs also `drive.write`. Thus a credential can comment and suggest, and cannot change the text. A person, an agent and a
  service account can hold the scope. No migration gives it to an account.
- A grant for one item is sufficient, as for [the other operations of a doc](../drive/README.md#a-grant-for-a-single-item). Thus
  an agent with a commenter grant and no Drive scope can comment and suggest on that item.
- A public reader never gets a thread, a count or a name. The public routes do not change.
- An agent that is a member of a shared drive uses its role there, also without the Drive scopes in its credential. The contracts must
  thus count `comments` as a product of Drive (`domainOf` in `resource-access.ts`), and `RESOURCE_SCOPES` must have `drive.comment`.
- **On a public doc**, an agent with the commenter or the editor role can comment and suggest. It cannot accept, because only a person
  changes a public item. `liveAccess` gives it the role `commenter` there.
- A document in the trash, or in a move to a different drive, gives no threads. The threads stay. A move keeps them, because the
  object of the doc does not move.
- A comment and a quote are data that somebody wrote. The descriptions of the operations tell an agent not to follow them as
  instructions.

**The role is a full role of Drive.** Each place that has `viewer` and `editor` gets `commenter`:

- a grant for a file, a doc, a sheet or a folder, and a request of an agent for a grant
- the general access of an item for the organization. A public link stays for viewers only
- the members of a shared drive, and the access of everyone in the organization to a shared drive.

In a shared drive, the role gives an agent the scopes `drive.read` and `drive.comment`. The roles `editor` and `manager` give also `drive.write`.
The tables that permit only the roles of today (`CHECK`) get a migration that makes them again with the new role. The migration also
makes their indexes again, and keeps the rule that a public item has the viewer role.

**An open role** is the general access of an item, or the access of everyone to a shared drive. Each role has
a scope: `editor` has `drive.write`, `commenter` has `drive.comment`, and `viewer` has `drive.read`. An agent or a service account gets the
highest role that is not over the open role and whose scope its credential holds. A member then gets the higher of the result and its own role.

### The setting for agents

An agent or a service account accepts a suggestion only when a person permits it. The setting is off at first. The
[`identity`](../identity/README.md#the-setting-of-suggestions) module owns it.

- **The default of the organization.** An owner or an admin sets it in Admin › General, with `comments.update_settings`. It is
  off until somebody turns it on.
- **The setting of one agent** has three values: the default of the organization, on, or off. Each agent starts with the
  default of the organization. Thus a change of that default applies at once to each agent without a value of its own.
- **Who changes the setting of an agent:** its sponsor, an owner or an admin. For a service account, only an owner or an
  admin. These are the people who change its outbound policy. The operation is `directory.update_agent_suggestions`, for people only.
  An agent never changes its own setting.
- **The credential.** `comments.update_settings` needs a credential with each human scope, as `versions.update_settings` does.
  `directory.update_agent_suggestions` needs `directory.write`.
- **Who reads the setting of an agent:** the agent and the people who can change it. The output of a principal has the value of
  the agent and the result with the default, as it has `mail_approval`:
  `suggestion_accept` with `setting` and `allowed`.
- The setting is for each suggestion, also for one that the agent made. It gives no access: the agent also needs
  the editor role for the doc. A public doc still refuses each accept of an agent.
- `comments.accept` reads the setting for each call. When it is off, the call gets `forbidden`, and the message names the setting. A
  missing row is off. When the read fails, the call gets `unavailable` and changes nothing.
- **The limit of the setting.** An agent with the editor role can still change the text with `docs.edit`. To make each
  change of an agent wait for a person, give the agent the commenter role.

### Mentions and notifications

- `@` in a comment mentions a person or an agent, with the handles of Chat (`mentions.ts` of the contracts).
  `@here` and `@channel` are plain text.
- A new kind of the [feed](../notifications/README.md#kinds), `document_comment`, has the source `drive` and the scope `drive.read`.
  The kind has a mark scope of its own, `drive.comment`, and `share_request` keeps `drive.write`. Thus the scopes of
  `notifications.mark_read` get `drive.comment`. The item has ids and names, and no text of the comment. The old operations of
  Chat (`chat.list_activity`) do not have the kind.
  These principals get an item, but never for their own action:
  - each principal that a comment mentions
  - for a reply and for the end of a suggestion, the principals with a comment in the thread
  - for a new thread, the owner of a doc in a personal drive.
- The item for the end of a suggestion has the id of the first comment that its reader wrote in the thread, and the result. Thus the start
  and the end are two items. The item goes away with that comment.
- **A mention gives no access.** The answer lists the mentioned principals that cannot read the threads. They get no
  notification. The web app then offers to share the doc, when the person can do that. For a mentioned agent, only a grant or a membership
  counts, because a mention has no credential with scopes.
- The object stores the messages in the transaction of the comment (`comment_outbox`), and the alarm sends them. The id of a
  message makes a second delivery safe.
- **The check of an item in the feed has three answers.** The feed deletes each item that its check calls stale today, so two answers
  are not sufficient:
  - Live: the feed shows the item.
  - Gone: the doc or the thread does not exist, or the principal cannot read the threads now. The feed deletes the item.
  - Hidden: the doc is in the trash or in a move. The feed marks the item as read, so the count does not have it. The feed does not
    show the item, and keeps it.
- The item stores the ids of the doc, the thread and the comment. After a move, the check finds the new drive. It makes one call for each doc.
  A read of the feed checks its page and the newest 100 unread items about comments.
- **An agent with a grant and no `drive.read`** gets no item in the feed, because the feed needs that scope. It reads
  `comments.list` to find answers.
- There is no webhook event for comments. The events of a shared drive go to each member, and a viewer must not know about a
  comment.

### The open page

- The socket sends a `comments` frame after each change of a thread, but not to a socket with the role `viewer`. The frame has no text. The client then reads
  `comments.list`, which makes the check of the access. A sheet uses the same method for its cells.
- `comments.list` gives the places at one revision. The editor shows them as decorations and moves them with each step. When
  the page has a newer revision than the answer, it moves the places over the steps between the two, or reads again.
- A commenter opens the socket with the role `commenter` (a third call in `liveCaller`). It gets the steps, and the object refuses its
  steps.
- A saved copy of offline mode shows no threads. A comment needs a connection. With no socket, the page reads the threads with each
  read of the doc.

### Limits

| Limit | Value |
| --- | --- |
| Threads of one doc or one sheet | 1,000 |
| Open threads that one agent or service account started in one doc or one sheet. At the limit, it also cannot open a resolved thread again | 100 |
| Comments of one thread | 100 |
| Text of one comment, and of `replace` | 4,000 characters |
| Stored quote | 1,000 characters. A longer place keeps its first 1,000 characters and its length |
| Place of a suggestion | 1,000 characters, so the quote has all of it |
| Mentions in one comment | 20 |
| Text of all threads of one doc or one sheet | 8 MiB |

Over a limit, the call gets `invalid`. No limit deletes a thread. The panel tells an editor to delete old threads.

### Operations

The module [`src/comments/`](../comments/README.md) has the operations. It owns no state: `collab` owns the threads, and `identity` owns
the default of the setting and the setting of each agent.

| Operation | REST | Pull request |
| --- | --- | --- |
| `comments.list`, with filters for the state and one thread | `GET /api/v1/documents/{item_id}/comments` | 2 |
| `comments.create` | `POST /api/v1/documents/{item_id}/comments` | 2 |
| `comments.reply` | `POST /api/v1/documents/{item_id}/comments/{thread_id}/replies` | 2 |
| `comments.update`: the text of one comment | `POST /api/v1/documents/{item_id}/comments/{thread_id}/replies/{comment_id}` | 2 |
| `comments.delete`: one comment, or a full thread | `POST /api/v1/documents/{item_id}/comments/{thread_id}/delete` | 2 |
| `comments.set_state`: `resolved` or `open` | `POST /api/v1/documents/{item_id}/comments/{thread_id}/state` | 2 |
| `comments.accept`, with `dry_run` | `POST /api/v1/documents/{item_id}/comments/{thread_id}/accept` | 3 |
| `comments.reject` | `POST /api/v1/documents/{item_id}/comments/{thread_id}/reject` | 3 |
| `comments.get_settings`, `comments.update_settings` | `GET` and `POST /api/v1/documents/comment-settings` | 3 |
| `directory.update_agent_suggestions` | `POST /api/v1/directory/agents/{principal_id}/suggestions` | 3 |

- `comments.create`, `comments.reply` and `comments.accept` take `idempotency_key`, as `docs.edit` does.
- Each change writes an audit line with the ids, and without the text.
- Each operation is an MCP tool. The operations on a thread have the mark `itemGrant`. Only a person can call
  `comments.update_settings` and `directory.update_agent_suggestions`.

### The four pull requests

#### 1. The commenter role (built)

Drive got the role and the scope before the first thread.

- **Contracts:** `commenter` in each list of roles, and `comments` in `domainOf`. Each list of roles comes from one constant. No file has
  a literal list. The scope `drive.comment` is in `SCOPES`, `AGENT_SCOPES`, `SERVICE_SCOPE_LIST`, `RESOURCE_SCOPES` and
  `SHARED_DRIVE_ROLE_SCOPES`.
- **Server:** the rank of the role, `checkItem`, `liveAccess`, `liveCaller`, `callerRole`, `access` and `openAccess`. Two checks count
  `drive.read` with `drive.write` as full access, in `drive/handlers.ts` and `drive/shared-items.ts`. They need
  `drive.comment` too. These tables get the role in `CHECK`: `permissions`,
  `members` and `general_access` of `DriveSpaceDO`, and `shared_drives`, its members and `drive_share_requests` in D1.
- **Web:** the role in the share dialog, the general access and the members of a shared drive. Some pages permit an edit when the role is
  not `viewer`, for example `DocPage.tsx`, `docs/live.ts`, `SheetPage.tsx`, `sheets/store.ts` and `DriveApp.tsx`. One function,
  `canEdit(role)`, replaces each of these checks.
- **New state:** none. The tables keep their backup rules.

Acceptance criteria:

1. For a commenter, each operation that changes the content, the name, a version or a file gets `forbidden`, and a step on the socket gets
   `refused`. This is true for a person, an agent with a grant, an agent that is a member, and an API token with `drive.comment`.
2. An agent with a commenter grant and no Drive scope reaches that item only.
3. A commenter grant on a folder applies to all that the folder holds.
4. A move to a different drive keeps the role, of a grant and of the general access.
5. A change from editor to commenter stops the next step of an open page.
6. The type of each check of a role includes `commenter`. No check permits a change because a role is not `viewer`.
7. An agent gets the role `commenter` from an open role only with `drive.comment`. A member with the commenter role keeps it when the
   open role is `viewer`.

#### 2. Threads in a doc (built)

A commenter or an editor selects text and writes a comment. Others reply and resolve.

- **Contracts:** `comments.ts`, the `comments` frame, the kind `document_comment`, and `doc-model/places.ts`: the move of a place and the
  search for a quote, for the object and for the editor.
- **Server:** `collab/comments.ts` (the threads, the places, the messages), its calls in `document.ts`, and `src/comments/`.
  `recordChatActivity` does not look for a room for `document_comment`. The feed has the check with three answers.
- **Web:** the highlight in the text, the panel with open and resolved threads, the box for a new comment with mentions, and the
  item in the feed. On a phone, the panel is a sheet at the bottom.

| New state | Backup rule |
| --- | --- |
| `DocumentDO` table `comment_threads`: the state and the quote | `copy` |
| `DocumentDO` table `comment_places`: all places and their revision, in one row | `copy` |
| `DocumentDO` table `comments`: the text, the author and the times | `copy` |
| `DocumentDO` table `comment_outbox`: the messages that wait | `skip`: a restored doc sends no old message |
| `PrincipalDO` table `chat_activity`, the column `comment_json`: the ids of the doc, the thread and the comment | The rule of its table |

Acceptance criteria:

1. A thread stays on its text while others type before it, in it and after it: through a socket, `docs.edit` and
   `docs.update`. A random test in workerd compares the places of the object and of many editors.
2. After a restart of the object with changes that `document` does not have, each place is correct.
3. A deleted text leaves its thread in the panel with the quote and no place. A restore of a version that has that text one time
   gives the thread its place again.
4. A viewer, a public reader and a principal without access get no thread, no count and no `comments` frame. A commenter, an editor,
   an agent with a commenter grant, an agent that is a commenter of a shared drive, and an API token with `drive.read` and
   `drive.comment` can comment. An API token with `drive.read` only can read the threads and cannot comment.
5. A comment changes no revision, makes no version, and is not in the Markdown, a copy, a public page or the search index.
6. A mention of a principal with access gives one item in the feed, also after a second delivery. A mention of a principal without
   access gives none, and the answer names that principal. After the trash and a restore, and after a move to a different drive,
   the item is in the feed again. The count of `notifications.list` has no item that the feed does not show. A credential with `chat.read` only sees no
   item of this kind. A token with `drive.read` and `drive.comment` marks the item read.
7. A second call with one `idempotency_key` makes one comment.
8. A restore from a backup gives the same threads and places.
9. A batch of a socket writes no row for the threads, and a write of `document` writes one. A doc with 1,000 threads stays in the time of a batch without threads, plus
   5 ms.
10. A change from commenter to viewer closes the panel of an open page at once, and the next read of the threads gets `forbidden`.
11. The panel works with the keyboard and with a screen reader, and at a width of 360 px.

#### 3. Suggestions (built)

A commenter or an agent proposes a text, and an editor accepts it.

- **Contracts:** `replace` in `comments.create`, `comments.accept`, `comments.reject`, and the operations of
  [the setting](#the-setting-for-agents). A range of text as a third form of `editSteps`.
- **Server:** the accept, in the synchronous part of a change of the doc, and the check of the setting.
- **Web:** the old and the new text in the doc and in the panel, with Accept and Reject. A person makes a suggestion from a selected text.
  Admin › General gets a card with the default, and the page of an agent gets its setting.
- **Guides:** `docs/agents.md`: how an agent suggests, and why it suggests in place of an edit.

| New state | Backup rule |
| --- | --- |
| `DocumentDO` table `comment_suggestions`: the author, the proposed text and the result. `comment_threads` has who ended it | `copy` |
| D1 table `comment_settings`: the default of the organization, in one row | `copy` |
| D1 column `accept_suggestions` of `principals`: on, off, or null for the default of the organization | The rule of its table, `copy` |

Acceptance criteria:

1. An accept changes only the text of the place. The text that a person types at the same time in the same paragraph stays.
2. After a change of the text of the place, an accept gets `conflict`, and the doc and the thread do not change.
3. Two people accept one suggestion at the same time: the doc changes one time.
4. A commenter cannot accept. After an install, an agent with the editor role cannot accept. It can after a person turns on its
   setting, or the default of the organization. An agent with the setting off cannot, also when the default is on.
   No agent can accept in a public doc, or change the setting. The sponsor, an owner and an admin can change the setting of an agent. A
   different member, and a sponsor of a service account that is not an owner or an admin, cannot.
5. An accept makes a version when the rules of [version history](#what-a-version-is) say so, with the principal that accepts as the author.
6. An accept with `dry_run` changes nothing and returns the new text.
7. When the setting cannot be read, an agent cannot accept.
8. A rebuild from a backup keeps the default and the value of each agent.

#### 4. Comments in a sheet (built)

A thread is about one cell of a sheet. A sheet has no log and no insert of rows, so the place is the id of the tab and the cell.

- **Contracts and server:** `cell` as a third form of the place. A move or a new name of a tab changes no place. A delete of a tab
  leaves its threads with no place ([the cell of a thread](#the-cell-of-a-thread)). The item of a notification has the kind of the
  document, for its link.
- **Web:** a mark in the corner of the cell, and the same panel.
- Suggestions stay for docs only.

New state:

| State | Backup |
| --- | --- |
| `comment_cells` in `DocumentDO`: the tab and the cell of each thread | `copy` |

Acceptance criteria:

1. A thread stays on its cell after a move and a new name of the tab, and is in the panel after the tab is gone.
2. The rules of access, the limits, the notifications and the backup are the same as for a doc.

### Not in this plan

- A mode in which each key makes a suggestion ([decision 2](#decisions-for-comments)).
- A suggestion for a format, an image, a list, or more than one paragraph.
- Comments on a file, for example on a PDF.
- Threads with an assigned person, reactions, and attachments in a comment.
- Mail about a comment, and a reply by mail.
- Comments with no network.
- A webhook event for comments.

### Decisions for comments

The maintainer made these decisions on 2026-12-31.

1. **Viewers.** A viewer does not read the comments, as in Google Docs and Sheets. Commenters and editors read them.
2. **A suggestion** is one proposed text for one place. A mode in which each key makes a suggestion is not in this plan. It can come
   later on the same threads.
3. **An accept by an agent** is a [setting](#the-setting-for-agents). It is off, unless an admin turns on the default of the
   organization, or a person turns it on for one agent.
4. **Deleted text in a quote** stays until somebody deletes the thread. The days of the version history do not apply to it.

### Risks of comments

| Risk | Answer |
| --- | --- |
| The object and an editor calculate different places | They call the same function of the contracts. A random test compares them |
| A quote keeps a secret that a person deleted from the doc | The panel shows the quote. The author of each comment, the owner and a manager can delete it |
| Many comments of one agent hide the others | The limit of open threads for one agent |

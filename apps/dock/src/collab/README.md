# `collab` module

> Status: **started**. `DocumentDO` holds the content of one doc or one sheet, with a revision
> counter, and the attachments of the document (the images of a doc). A doc also has a log of its
> recent changes, so a write from an old revision can merge. People and agents change a doc at the same time through
> [its socket](#the-socket-of-a-doc), and a sheet has [a socket](#the-socket-of-a-sheet) too. Comments and version
> history are not built yet. [Real-time editing](#real-time-editing-plan) has the plan and its decisions.
> Keep this README current as the module grows. It is the module's contract.

| | |
| --- | --- |
| **Purpose** | Real-time collaboration engine shared by Docs, Sheets and Slides: `DocumentDO` (live sync over hibernatable WebSockets, persistence, compaction, checkpoints), presence, comments, suggestions plumbing, version history, server-side editing harness. |
| **Owns** | `DocumentDO` (the content, its revision, the attachments, and the log of recent changes of a doc, the resume ids of its clients, its sockets, and the message for the drive of the item), and the R2 objects of the attachments. Later: comments, versions index, and version snapshots in R2. |
| **Live surface** | `GET /ws/documents/{space_id}/{item_id}` (WebSocket). The `docs` module has the route. See [The socket of a doc](#the-socket-of-a-doc) and [The socket of a sheet](#the-socket-of-a-sheet) |
| **Depends on** | `platform`, `identity` (the check of a credential), and the document model of `@asterra/contracts/doc-model`. It calls the drive of an item through the `DRIVE_SPACE` binding, and imports nothing from `drive`. |
| **Operations** | None of its own. `docs.list_editors` of the `docs` module and `sheets.list_editors` of the `sheets` module read the sockets. Later: `comments.*`, `versions.*` |
| **Data inventory** | See [Data inventory](#data-inventory). Backups: `DOCUMENT_BACKUP_TABLES` in `document.ts` ([archive](../archive/README.md)). |

Public surface: `index.ts` only. Other domains must not import files from this folder directly.

## What exists

| File | What |
| --- | --- |
| `document.ts` | `DocumentDO`: read, write with a revision check, the merge and the edits of a doc, the batches of a socket, the attachments, delete, and the alarm. The alarm writes a live doc, tells the drive of the item about a change, and deletes old changes and attachments that nothing uses |
| `log.ts` | `DocLog`: the log of a doc, its checkpoints, its limits (`LOG_LIMITS`), the resume ids, and the idempotency keys of `docs.edit` |
| `sockets.ts` | `DocSockets`: who has a doc or a sheet open, what each one can do, and the order of the frames |
| `batch.ts` | The checks of a batch from a client |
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
| `editors`, `role`, `moved`, `resume`, `refused` | To the client | As for a doc |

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
| The idempotency keys of `docs.edit`: the key with its principal, a hash of the request and the time | `DocumentDO` table `edit_keys` | 24 hours. A new key deletes the old ones. No text of the doc |
| The changes of each principal that wait for an audit line | `DocumentDO` table `edit_counts` | One row for each principal. No text of the doc |
| Who has a doc or a sheet open: the principal, the credential reference, the role, and the cursor or the selected cell | The attachments of the sockets of the `DocumentDO` | Goes away with the socket |
| The content of a doc at some old revisions | `DocumentDO` table `checkpoints` | Goes away with its changes |
| The revision and the time of the last write of the log to `document` | `DocumentDO` table `log_state` | One row |
| The content of a doc or a sheet, its revision, its text and the time of the last change | `DocumentDO` table `document` | One object for each doc and each sheet, keyed by the item id. At most 1 MiB of JSON |
| The message for the drive of the item | `DocumentDO` table `pending` | One row at most. Deleted after delivery or after the last retry |
| The attachments of a document (the images of a doc): the id, the R2 key, the size, the JSON of the owning module, the time of creation and the time from which nothing uses it | `DocumentDO` table `attachments` | At most 200 rows for a doc. A row goes away 24 hours after its last use, and with the document |
| The R2 keys of deleted attachments that R2 still has | `DocumentDO` table `attachment_deletes` | Empty after the alarm, when R2 is available |
| The bytes of each attachment | R2 `BLOBS`, key `document/<item id>/<attachment id>` | At most 10 MiB each. Not rebuildable: originals |

Backups: `DOCUMENT_BACKUP_TABLES` copies `document`, `attachments` and `attachment_deletes`. It skips `pending`
and the log (`changes`, `checkpoints`, `log_state`, `clients`, `edit_keys` and `edit_counts`). An export writes a live doc to `document` before its
first page. A doc that people change during an export of more than one page can get `consistent: false`.
The backup copies the blobs under `document/<item id>/`. A restore of a document needs its restored drive ([archive](../archive/README.md)).

## Not built yet

- Version history of a doc or a sheet (`versions.*`), and restore. A version must then keep the
  attachments that it uses
- Comments and suggestions (`comments.*`)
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
- 4,000 merges used the rule in [Writes over REST and MCP](#writes-over-rest-and-mcp). 3,281 merged and lost no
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

- **Version history** (`versions.*`): named versions and restore. A version must keep its images.
- **Comments and suggestions** (`comments.*`): a comment follows its text through the log. Drive needs a commenter
  role.
- **Slides** on the same log.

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

# `collab` module

> Status: **started**. The first layer exists: `DocumentDO` holds the content of one doc or one
> sheet, with a revision counter, and the attachments of the document (the images of a doc).
> Real-time sync, comments and version history are not built yet. [Real-time editing](#real-time-editing-plan)
> is the plan for them.
> Keep this README current as the module grows. It is the module's contract.

| | |
| --- | --- |
| **Purpose** | Real-time collaboration engine shared by Docs, Sheets and Slides: `DocumentDO` (live sync over hibernatable WebSockets, persistence, compaction, checkpoints), presence, comments, suggestions plumbing, version history, server-side editing harness. |
| **Owns** | `DocumentDO` (the content, its revision, the attachments, and the message for the drive of the item), and the R2 objects of the attachments. Later: update log, snapshots, comments, versions index, and version snapshots in R2. |
| **Depends on** | `platform`. It calls the drive of an item through the `DRIVE_SPACE` binding, and imports nothing from `drive`. |
| **Operations** | None yet. Later: `comments.*`, `versions.*` |
| **Data inventory** | See [Data inventory](#data-inventory). Backups: `DOCUMENT_BACKUP_TABLES` in `document.ts` ([archive](../archive/README.md)). |

Public surface: `index.ts` only. Other domains must not import files from this folder directly.

## What exists

| File | What |
| --- | --- |
| `document.ts` | `DocumentDO`: read, write with a revision check, the attachments, delete, and the alarm that tells the drive of the item about a change and deletes attachments that nothing uses |
| `index.ts` | `DocumentDO`, its types, `documentStub()` and `attachmentKey()` |

## `DocumentDO`

One object for each doc and each sheet. Its name is the id of the Drive item (`itm_…`).

- **Content.** The object stores one text: the JSON that the owning module made. `docs` stores the
  block tree of a doc. `sheets` stores the inputs of the cells. The object does not read the JSON.
- **Revision.** A document that nobody wrote is at revision 0. Each change adds 1.
- **Write.** `write()` replaces the content. With `baseRevision`, the write is refused with
  `conflict` when the document is at a different revision. Thus two writers cannot lose the change
  of each other. A write with the same content changes nothing and makes no revision.
- **No caller checks.** The object does not know its callers. The Worker asks the drive of the
  item first (`DriveSpaceDO.checkItem`), then reads or writes here.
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
- **Use.** A write of the content can name the attachments that it uses (`attachmentIds`).
  - The write is refused with `invalid` when the document does not hold one of them.
  - Each other attachment gets the time `unused_since`. A new attachment has that time from the start.
  - A write without `attachmentIds` (a sheet) does not change the use.
- **Sweep.** The alarm deletes each attachment that the content did not use for 24 hours
  (`ATTACHMENT_KEEP_MS`). In that time, an Undo in an editor can use the attachment again.
  - The rows go first, with their R2 keys into `attachment_deletes`, in one transaction. Thus a
    write cannot use an attachment whose bytes are on their way out.
  - Then R2 deletes the bytes. A key stays in `attachment_deletes` until R2 does not have it. After
    a failure, the alarm tries again in 5 minutes.
  - `addAttachment()` refuses a key that waits in `attachment_deletes` with `unavailable`.
- **One alarm.** The object has one alarm for two jobs: the message for the drive, then the sweep.
  A job sets the alarm only when no earlier alarm waits. Each alarm does the two jobs and then
  sets the time of the next sweep. Thus the alarm of one job can run the other job early, which
  changes nothing: a retry of the message is safe at each time.

## Data inventory

| State | Where | Notes |
| --- | --- | --- |
| The content of a doc or a sheet, its revision, its text and the time of the last change | `DocumentDO` table `document` | One object for each doc and each sheet, keyed by the item id. At most 1 MiB of JSON |
| The message for the drive of the item | `DocumentDO` table `pending` | One row at most. Deleted after delivery or after the last retry |
| The attachments of a document (the images of a doc): the id, the R2 key, the size, the JSON of the owning module, the time of creation and the time from which nothing uses it | `DocumentDO` table `attachments` | At most 200 rows for a doc. A row goes away 24 hours after its last use, and with the document |
| The R2 keys of deleted attachments that R2 still has | `DocumentDO` table `attachment_deletes` | Empty after the alarm, when R2 is available |
| The bytes of each attachment | R2 `BLOBS`, key `document/<item id>/<attachment id>` | At most 10 MiB each. Not rebuildable: originals |

Backups: `DOCUMENT_BACKUP_TABLES` copies `document`, `attachments` and `attachment_deletes`, and skips `pending`.
The backup copies the blobs under `document/<item id>/`. A restore of a document needs its restored drive ([archive](../archive/README.md)).

## Not built yet

- Sync over WebSockets (`/ws/`), presence and cursors ([the plan](#real-time-editing-plan)). Two editors of
  one document use `base_revision` now: the second writer gets `conflict` and reads again.
- The update log, snapshots, compaction and checkpoints
- Version history of a doc or a sheet (`versions.*`), and restore. A version must then keep the
  attachments that it uses
- Comments and suggestions (`comments.*`)
- Content over 1 MiB: stored in parts, or in R2

## Real-time editing (plan)

> Status: **planned**. No code exists. Each phase is one pull request. A pull request that completes a phase
> changes this section to what the code does.

**Goal.** People and agents change one doc or one sheet at the same time. Nobody loses text, and a change of a
different person does not stop the editor.

Today, the web app saves the whole doc 1.5 seconds after a change, with `base_revision`. The second writer gets
`conflict`, and the editor then stops. The person must copy the text by hand and load the new version.

### The engine: an ordered log of steps

A **step** is one small change of a ProseMirror document, for example "insert this text at this position". The
editor of the web app makes steps already. The `DocumentDO` of a doc gives the steps one order and stores them.

A batch of steps can be older than the document. The object then moves the steps over the newer batches, one batch
at a time, and stores the result. Each editor makes the same calculation with `prosemirror-collab`, so all editors
get the same doc.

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

- The Worker has 3.6 MiB now, and its budget is 5.0 MiB.
- To decode, apply and check the structure of one step took less than 0.13 ms (99th percentile), also at 1 MB.
- The check of a full doc with `DocContent` took 0.6 ms at 20 KB and 4 ms at 1 MB.
- 300 runs with 5 editors, delays and undo ended with the same doc in each editor.
- In a run with 25 editors, the object took all 969 batches when it moved old batches. When it refused old
  batches, it took only 125 of 1,130. Thus the object must move them.
- 4,000 merges used the rule in [Writes over REST and MCP](#writes-over-rest-and-mcp). 3,281 merged and lost no
  typed text. The rule refused 719, and 612 of those would lose text without the rule.

### One document model

The document of the editor and `DocContent` are not the same today. `docToContent` drops an image that the doc does
not hold and a bad link, and it corrects a heading level. A position in one form can thus be wrong in the other
form. The log needs one exact form.

- `@asterra/contracts/doc-model` is a new, separate export. It has the ProseMirror schema without DOM rules,
  `contentToDoc`, `docToContent`, the image rules, the text for the search index, the comparison and the merge.
  The code comes from `apps/web/src/features/docs/schema.ts` and `apps/dock/src/docs/content.ts`.
- `collab` and `docs` import that package. Thus `collab` still imports nothing from `docs`.
- Each write names its kind, `doc` or `sheet`. Only a doc has a log.
- **The exact rule.** The object takes a batch of a socket only when `contentToDoc(docToContent(doc))` equals the
  result. It completes nothing: an image must have its width, and a crop must have its 4 decimals. `docs.update` still
  completes an image, before the comparison.
- The editor makes each value correct before it goes into the document, also in a paste.

### Revisions and the log

- The revision of a doc counts steps. A change with 3 steps adds 3. The contract stays correct: "the revision
  grows with each change". A sheet still adds 1 for each write.
- One batch is one row of the new table `changes`. The object stores the row, then sends the batch to the sockets.
- The object keeps the current document in memory. After a sleep, it reads `document` and applies the newer rows.
- The alarm writes the content to `document` at most 5 seconds after a change. Each read returns the current
  document, not the older row. The alarm has more than one job, so it always keeps the earliest time.
- **Checkpoints.** A merge needs the document at an old revision, and a step cannot go back. Thus the table
  `checkpoints` keeps the content at the start of the log. It gets a new checkpoint after 2,000 steps, after 1 MiB
  of steps, and at the first change of a day. To get an old revision, the object starts at the checkpoint before it
  and applies the rows.
- **Limits.** The object deletes a checkpoint and its rows together, when the newest of those rows is 7 days old and
  `document` has them. Thus deleted text stays for 8 days at most. The alarm does this also when nobody opens the
  doc. The log has at most 8 MiB with its checkpoints: over that, the oldest checkpoint goes first.
- **An older release.** An operator can install an older release, which writes `document` and does not know the
  log. The log keeps the revision and the time of its last write to `document`. When `document` has other values,
  the object uses the content of `document` and deletes the full log and the resume ids. First, it sets the revision
  to the highest revision of `document` and the log, plus 1. Thus no revision has two different contents.

### Writes over REST and MCP

Each write of a doc goes through the log, also `docs.update`. The object compares the new content with the old
content and stores the difference as steps. Thus the write of an agent does not move the cursor of a person.

- `docs.update` without `base_revision` replaces the content, as today.
- `docs.update` with an old `base_revision` gets `conflict`, as today.
- The new input `on_conflict: "merge"` needs `base_revision`. The object finds two lists of blocks: the blocks that
  the call changed, and the blocks that others changed after `base_revision`.
  - A block is a child of the doc: a paragraph, or a full list. An insert between two blocks counts as that place.
  - When no block is in the two lists, the object merges the call.
  - A block with the same new content in the two lists is not a conflict. Thus a second call after a lost answer
    changes nothing.
  - When a different block is in the two lists, the call gets `conflict`. The message gives the index of each
    block at `base_revision`.
  - When the log does not reach back to `base_revision`, the call gets `conflict`.
  - After a merge, the caller does not have the text of the others. A next write from its old text, with the new
    revision, would remove that text. Thus the answer has `merged: true` and the merged `content` and `markdown`.
    The caller must continue from them. `docs/agents.md` gets this rule.
- **Markdown.** Markdown has no underline. With `markdown`, the object writes the old doc as Markdown, reads it
  back, and compares the call with that result. A block that the call did not change keeps its formats.
- **Limit of work.** The comparison takes at most 4 million pairs of blocks after the equal start and end. Two
  different docs of 1 MB have 13 million and took 0.8 seconds. Over the limit, the changed range is one block.

### The socket of a document

`GET /ws/documents/{space_id}/{item_id}` with a WebSocket upgrade. It uses the pattern of
[the socket of a room](../chat/README.md#the-socket-of-a-room): the authentication, the `Origin` check for a
session, hibernation, `ping`, the longest life of one hour, the close codes, and the activity log.

| Frame | Direction | Content |
| --- | --- | --- |
| `hello` | To the client | Protocol, revision, role, client id, resume id, and the content or the missing batches |
| `steps` | Two directions | The revision before the steps, the steps, the client id and the author |
| `ack` | To the client | The object has the batch, also when none of its steps is left after the move |
| `refused` | To the client | The object did not take the batch. The reason is a code |
| `resume` | To the client | The move or the wait ended. The client sends its batch again |
| `moved` | To the client | The new `space_id` of the item. The client opens a new socket there |
| `cursor` | Two directions | The selection of one client. Never stored. At most 2 each second |
| `revision` | To the client | A sheet has a new revision (phase 3) |

- A client has at most one batch on its way, and sends at most one batch each 250 ms.
- The object makes the client id and binds it to the principal. A client cannot use the id of a different client.
- An agent can open the socket. No agent needs it: each change is also an operation, and the MCP resource
  `drive.item` tells an agent about a change.

**When a connection stops.** This is normal: each socket ends after one hour at most.

- The client opens a new socket with its resume id and gets the missing batches. It finds its own batch in them by
  the client id, so it does not send the batch a second time.
- When the log does not reach back, the client gets the current content. It then merges the changes that are not
  saved, with the rule of `on_conflict: "merge"`. It has the last confirmed doc, so it needs no log.
- When that merge has a conflict, or after a restore, the editor shows the notice of today and keeps the text. A
  conflict is also possible with its own last batch, when the person typed more in that block. No text is lost.

**When the object refuses a batch.** The code tells the editor what to do:

- `moving` and `rate_limited`: the editor keeps its changes, waits and sends them again.
- Each other code, for example `forbidden`, `invalid` and `payload_too_large`: the editor stops, keeps the text and
  shows the notice of today. The editor checks the size of the doc before it sends, so a large paste gets a message
  first.

**Access.** The drive decides, as for each operation.

- A socket needs what `docs.get` needs. To send steps, it needs what `docs.update` needs. For a sheet,
  `sheets.get` decides. A grant for one item counts as it does for these operations.
- The Worker calls `DriveSpaceDO.checkItem` before the object accepts a socket. A viewer gets steps and cannot send
  them. A public reader without a sign-in gets no socket. An agent cannot change a public doc.
- **At once.** The table `live_documents` of the drive has each document with an open socket. A change of access,
  trash, a move or a permanent delete sends a check to those documents through the outbox of the drive. A folder
  gives access to the items in it, so the drive tells each of its live documents.
- **In 60 seconds.** Before it takes or sends a frame, the object looks for a check that is 60 seconds old, as a
  room does. This is also true for the write of an operation. One call
  then checks the roles of all sockets, and one query checks their credentials. A changed scope or an archived
  principal can thus have access for 60 seconds more.
- A row of `live_documents` ends after 2 hours if the document does not renew it. A restore of the drive deletes
  the rows, and the next check puts them back.
- **A move to a different drive.** The drive tells the document at the start, at the commit and at a cancel of the
  move. Between them, the object refuses steps with `moving`, and the editor waits. After the commit, the object asks
  the new drive about the principal of each socket. A principal with access gets the frame `moved` with the new
  `space_id`, and its resume id still works. Then each socket closes.
- **Old text.** The log holds text that somebody deleted. A person who gets access later must not read it. Thus a
  new socket gets the current content. Only the principal of a resume id gets older batches, and never from before
  the first `hello` of that id.

**Checks of a batch.** A step comes from a client, so it is hostile input.

- The object allows only the step types that the editor uses.
- It applies the exact rule and `DocContent` to the children of the doc that the batch changed. It also checks the
  levels, the held images and the size. It keeps a count of the size, so it does not write the full JSON.
- A batch that fails changes nothing. The size and the rate of the frames have a limit.

### The drive, the audit and the events

Today, each save tells the drive and writes one audit line. Live edits need a limit:

- The object tells the drive at most one time each 10 seconds while people type, and one time after the last
  change. Thus the search index, the modified time and `drive.item.updated` can be 10 seconds late.
- A socket writes one `docs.update` audit line at the first change of a principal, then at most one each 10
  minutes. The line has the count of the changes. An operation writes its own line, as today.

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

### Data inventory of the plan

| State | Where | Backup |
| --- | --- | --- |
| The batches, with the author, the client id and the time | `DocumentDO` table `changes`. 8 days, at most 8 MiB with the checkpoints | Skipped |
| The content at some old revisions | `DocumentDO` table `checkpoints` | Skipped |
| The revision and the time of the last write to `document` | `DocumentDO` table `log_state`, one row | Skipped |
| The resume ids, with the principal and the first revision | `DocumentDO` table `clients`. 8 days | Skipped |
| The documents with open sockets | `DriveSpaceDO` table `live_documents` | Skipped |
| The cursors | The memory of the `DocumentDO`, and the attachments of the sockets | None |

- An export writes the current content to `document` before its first page. A doc that people change during an
  export of more than one page can get `consistent: false`, as each active object can.
- A restore and `destroy()` also drop the document in memory. A restore closes each socket, as today.

### Phases

#### Phase 1: one model, the log, and merges for agents

**Goal.** Each write of a doc goes through the log. An agent can merge an old write. A person sees no difference.

- Add `@asterra/contracts/doc-model`, and use it in the web app and the dock.
- **Images.** The editor keeps an image that uploads in the document now, and leaves it out of a save. It must show
  a decoration instead, and insert the image after the upload. This applies to a file, a paste and an undo.
- Add the tables, the load after a sleep, the write of the content by the alarm, and the backup rules.
- Add the comparison and `on_conflict: "merge"`, and describe it in [`docs/agents.md`](../../../../docs/agents.md).

**Acceptance criteria**

1. `docToContent` and `contentToDoc` give back the same doc for each node, mark and attribute, also for a doc in the
   editor while an image uploads.
2. A person changes block 1. An agent then writes block 5 from the old revision with `merge`. The doc has the two
   changes. The same is true with `markdown`, and an underline in block 3 stays.
3. The same calls for one block give `conflict`, and nothing changes.
4. The same merge call a second time changes nothing. The answer of a merge has the text of the other person.
5. A new instance of the object gives the same content and revision as the instance before it.
6. A doc from an earlier release opens and changes with no migration.
7. After a write by the code of the older release, the object uses that content, an empty log and a new, higher
   revision. A merge from a revision before that gets `conflict`.
8. The log stays in its limits of time and size, and a merge from a deleted revision gets `conflict`.
9. A restore gives the content of the snapshot and an empty log.
10. An agent, a service account and a delegated token without access get the refusals of today for a merge.

#### Phase 2: live Docs

**Goal.** Two people type in one doc and see the text of each other in less than one second.

- Add the socket, the access rules, `live_documents`, and the limits for the drive and the audit.
- The editor uses `prosemirror-collab`. Undo removes only the changes of the person.
- Show the cursor and the name of each editor. Show who has the doc open in the header, with a label for an agent.
  Add `docs.list_editors`, so an agent gets the same list.
- When the socket closes, the editor stays open. The header shows "Not connected", and the browser asks before it
  closes the tab.
- When the socket cannot open after 3 tries, the editor uses the save of today with `on_conflict: "merge"`, and
  reads the doc each 15 seconds. After each merge, the editor takes the merged content and puts its newer changes
  on it, with the same merge.

**Acceptance criteria**

1. Playwright: two browsers type in one paragraph and in different paragraphs. The two pages and `docs.get` show the
   same text.
2. A connection that stops during a send adds the text one time only.
3. A client that is older than the log merges its changes. A conflict shows the notice and keeps the text.
4. With no socket, a person saves two times. A different person changes another block before each save. The doc has
   all the changes.
5. The owner removes an editor, also through a parent folder. The next step of that editor does not change the doc.
6. An editor who becomes a viewer keeps the page and cannot type. A doc in the trash refuses steps.
7. The doc becomes public. The open socket of an agent then cannot send steps.
8. The doc moves to a shared drive. A member of that drive, and a person with only a grant for the doc, continue
   with no lost text. A person without access gets no new steps. A cancelled move lets the editors continue.
9. A person who gets access after a delete of text cannot read that text through the socket.
10. These change nothing: a step that is not valid, a false client id, an image that the doc does not hold, and a
    frame over the limit.
11. Humans, agents, service accounts and delegated tokens have allow and deny tests.
12. An undo does not remove the text of a different person.
13. A restore closes the sockets, and an open editor does not write over the restored content.
14. One hour of changes makes at most 7 audit lines for one principal, and one message to the drive each 10 seconds.

A load scenario in [`tools/load`](../../../../tools/load/README.md) measures 25 clients that type at the same time. The
target is one second for the 95th percentile. It is not a gate of a pull request.

#### Phase 3: live Sheets

**Goal.** A change of a cell shows for each person in a second.

A sheet needs no log. Each operation reads the newest sheet, changes only its cells, and tries again when a
different writer was first.

- The web app stops the use of `base_revision` for cells and formats. The last write of one cell wins.
- An operation stops after 3 tries today. Many writers can use them all, so the limit becomes 10, with a short
  random wait. The web app also sends a change again after `conflict`.
- After each write, the object sends `revision` to the sockets. A page then reads its active tab, at most one time
  each second, because each read calculates the sheet.
- Show the selected cell of each person. Add `sheets.list_editors`.

**Acceptance criteria**

1. Two people change different cells at the same time, and no page shows a conflict. The two changes stay.
2. A formula shows the new result in each open page, also when an agent changed the cell.
3. A person types in a cell while a different person changes it. The typed text stays until the person leaves the
   cell.
4. When somebody deletes the open tab, the page shows a message and a different tab.
5. The access criteria 5 to 8 and 11 of phase 2 pass for a sheet.

#### Phase 4: changes to a part of a doc

**Goal.** An agent changes one sentence and does not send the full doc.

- Add `docs.edit`. It can replace a text that is in the doc one time. It can also insert, replace and delete blocks.
- One call applies all its edits or none. It takes `base_revision`, `dry_run` and an idempotency key.

**Acceptance criteria**

1. An agent replaces one sentence while a person types in the same paragraph. The typed text stays.
2. A text that is not in the doc, or is in it two times, gets `invalid` and changes nothing.
3. A call with one bad edit changes nothing. `dry_run` changes nothing.
4. The same idempotency key applies the edits one time.
5. REST and MCP have allow and deny tests for a human, an agent, a service account and a delegated token.

#### Later layers

Each one needs its own plan.

- **Version history** (`versions.*`): named versions and restore. A version must keep its images.
- **Comments and suggestions** (`comments.*`): a comment follows its text through the log. Drive needs a commenter
  role.
- **Slides** on the same log.

### Decisions for the maintainer

1. **Engine.** A log of steps, or a CRDT? The plan recommends the log. Phase 1 depends on this answer.
2. **Deleted text.** The log keeps it for 8 days at most, and no operation returns it. Is that time correct?
3. **Names.** Each person with a sign-in and access sees who has the doc open, also a viewer. Is that correct? The
   other choice shows only the editors.
4. **Default of a conflict.** `on_conflict` is `fail` when a call does not give it. No current agent then gets a
   different result.

### Risks

| Risk | Answer |
| --- | --- |
| The object and an editor move a batch with a different result | The same package and version in the two places. A random test with many editors in workerd (phase 2) |
| A doc that is one very long list is one block, so each merge in it has a conflict | Correct for the first version. `docs.edit` works on the text in a block |
| An operator installs an older release. It does not read the log, and its backup refuses a doc with the new tables | The content in `document` is at most 5 seconds old. The release notes tell the operator to stop edits first |
| An old tab stays open after the upgrade | It uses `docs.update` with `base_revision` and gets `conflict`, as today |

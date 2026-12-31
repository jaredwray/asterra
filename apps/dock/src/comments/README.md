# `comments` module

> Status: **built**. A person or an agent with the commenter role or the editor role reads and writes the comment threads of
> a doc or a sheet, and suggests a new text in a doc ([plan](../collab/README.md#comments-and-suggestions)).
> Keep this README current as the module grows. It is the module's contract.

| | |
| --- | --- |
| **Purpose** | The operations of the comments of a doc or a sheet, and the check of a notification about a comment. The [`collab`](../collab/README.md#comments-and-suggestions) module keeps the threads and moves the places in a doc with the text. |
| **Owns** | No state. |
| **Depends on** | `platform`, `identity` (the directory, for the mentions, and the setting of suggestions), `collab` (the threads), `drive` (the check of the role, and who can read the threads), `sheets` (the check that a cell is in the grid). |
| **Operations** | `comments.list`, `comments.create`, `comments.reply`, `comments.update`, `comments.delete`, `comments.set_state`, `comments.accept`, `comments.reject`, `comments.get_settings`, `comments.update_settings` |
| **Data inventory** | None of its own. The threads and the notifications that wait are in `DocumentDO` ([`collab`](../collab/README.md#data-inventory)). |

Public surface: `index.ts` only. Other domains must not import files from this folder directly.

## What exists

| File | What |
| --- | --- |
| `handlers.ts` | The handlers of the operations: the check of the drive, the mentions, the call of the object of the document, and the audit line |
| `live.ts` | `liveComments`: whether a notification about a comment still shows. [`notifications`](../notifications/README.md#kinds) calls it |

## Operations

Each operation on a doc or a sheet needs the commenter role or a higher role for it. A read needs `drive.read`. Each other operation needs
`drive.read` and `drive.comment`. A grant on the item is sufficient for an agent. `comments.accept` and `comments.reject` are for a doc only. A viewer gets `forbidden`.

| Operation | What |
| --- | --- |
| `comments.list` | The threads with their comments, and the place of each thread at `revision`. In a sheet, `cell` has [the tab and the cell](../collab/README.md#the-cell-of-a-thread). `state` and `thread_id` narrow the list |
| `comments.create` | Starts a thread. `find` names a text that is in the doc one time. `range` names two positions at `base_revision`. In a sheet, `cell` and `tab_id` name a cell. Without a place, the thread is about the full document. `replace` makes the thread a suggestion |
| `comments.reply` | Adds a comment to a thread. The state of the thread does not change |
| `comments.update` | Changes the text of a comment. Only its author can do this, also when the caller owns the document |
| `comments.delete` | Deletes one comment, or a full thread. A person or an agent deletes their own comments. The owner of the document, or a manager of its shared drive, deletes each comment |
| `comments.set_state` | Resolves a thread, or opens it again. It refuses a suggestion |
| `comments.accept` | Puts the text of a suggestion into the doc and resolves the thread. `dry_run` changes nothing and returns the new text |
| `comments.reject` | Ends a suggestion without a change of the doc |
| `comments.get_settings`, `comments.update_settings` | [The default](../identity/README.md#the-setting-of-suggestions) that lets agents accept. For people only. Only an owner or an admin changes it |

- A comment changes no revision of the document and makes no version. It is not in the Markdown, a copy, a public page or the
  search index.
- A document in the trash gives `invalid`, and a document in a move to a different drive gives `conflict`. The threads stay.
- `idempotency_key` makes a retry of `comments.create` and `comments.reply` safe for 24 hours.
- A comment is plain text. MCP marks it as untrusted content.
- Each change writes an audit line with the ids of the document, the thread and the comment, and without the text.
- The limits are in `COMMENT_LIMITS` of the contracts. Over a limit, the call gets `invalid`.

## Suggestions

[`collab`](../collab/README.md#suggestions) has the rules of a suggestion and of its place.

- **Accept** needs the editor role and the scopes `drive.read`, `drive.comment` and `drive.write`. An agent or a service account
  also needs its setting. The handler reads the setting from D1 for each call. An agent cannot accept in a public doc.
- **Reject** needs the editor role, or the caller is the author of the suggestion. A different commenter gets `forbidden`.
- The object of the doc changes the text and ends the suggestion in one transaction. The principal that accepts is the
  author of the change. The handler then tells the drive of the doc, as `docs.edit` does.
- An accept gets `conflict` when the text of the place is not the quote, or when the suggestion ended before. A second reject
  returns the thread and changes nothing.
- `idempotency_key` makes a retry of an accept safe for 24 hours. The second answer has no `block`.

## Mentions

`@` and a handle mention a person or an agent, with the rules of [Chat](../chat/README.md). `@here` and `@channel` are
plain text. The comment stores the ids and the labels of the mentioned principals.

A mention gives no access. `without_access` in the answer has the mentioned principals that cannot read the threads. They get no
notification.

## Notifications

These principals get an item of the kind `document_comment` in their feed, but never for their own comment:

| `reason` | Who |
| --- | --- |
| `mention` | Each principal that the comment mentions. After a change of the text, only a principal that the old text did not mention |
| `reply` | Each principal with a comment in the thread |
| `comment` | The owner of a doc or a sheet in a personal drive, for a new thread |
| `suggestion` | The owner of a doc in a personal drive, for a new suggestion |
| `accepted`, `rejected` | Each principal with a comment in the thread, for the end of a suggestion |

- A principal gets at most one item for one comment and one for the end of a suggestion, and only when it can read the threads.
- The object of the document stores the messages in the transaction of the comment, and its alarm sends them. The id of a message
  makes a second delivery safe.
- The feed asks `liveComments` before it shows an item:
  - `live`: it shows the item, with the kind of the document (`doc` or `sheet`), and the drive and the name that it has now. The check follows a doc to its new drive. A drive
    keeps the new place of a doc for 30 days.
  - `hidden`: the doc is in the trash or in a move, or the search for its new drive stopped after 10 drives. The feed keeps the item and does not show it.
  - `gone`: the comment does not exist, or the principal cannot read the threads now. The feed deletes the item.
- An agent with only a grant and no `drive.read` gets no feed item to read. It reads `comments.list`.

Tests: `apps/dock/test/comments.test.ts`, `apps/dock/test/sheet-comments.test.ts`, `apps/dock/test/suggestions.test.ts`, `apps/web/test/docsLive.test.ts`, `apps/web/test/docsComments.test.ts`,
`apps/web/test/sheetComments.test.ts`, `e2e/tests/docsComments.spec.ts` and `e2e/tests/sheetsComments.spec.ts`.

# `comments` module

> Status: **started**. A person or an agent with the commenter role or the editor role reads and writes the comment threads of
> a doc. Suggestions, and comments in a sheet, are not built yet ([plan](../collab/README.md#comments-and-suggestions)).
> Keep this README current as the module grows. It is the module's contract.

| | |
| --- | --- |
| **Purpose** | The operations of the comments of a doc, and the check of a notification about a comment. The [`collab`](../collab/README.md#comments-and-suggestions) module keeps the threads and moves their places with the text. |
| **Owns** | No state. |
| **Depends on** | `platform`, `identity` (the directory, for the mentions), `collab` (the threads), `drive` (the check of the role, and who can read the threads). |
| **Operations** | `comments.list`, `comments.create`, `comments.reply`, `comments.update`, `comments.delete`, `comments.set_state` |
| **Data inventory** | None of its own. The threads and the notifications that wait are in `DocumentDO` ([`collab`](../collab/README.md#data-inventory)). |

Public surface: `index.ts` only. Other domains must not import files from this folder directly.

## What exists

| File | What |
| --- | --- |
| `handlers.ts` | The handlers of the operations: the check of the drive, the mentions, the call of the object of the doc, and the audit line |
| `live.ts` | `liveComments`: whether a notification about a comment still shows. [`notifications`](../notifications/README.md#kinds) calls it |

## Operations

Each operation needs the commenter role or a higher role for the doc. A read needs `drive.read`. Each other operation needs
`drive.read` and `drive.comment`. A grant on the doc is sufficient for an agent. A viewer gets `forbidden`.

| Operation | What |
| --- | --- |
| `comments.list` | The threads with their comments, and the place of each thread at `revision`. `state` and `thread_id` narrow the list |
| `comments.create` | Starts a thread. `find` names a text that is in the doc one time. `range` names two positions at `base_revision`. Without the two, the thread is about the full doc |
| `comments.reply` | Adds a comment to a thread. The state of the thread does not change |
| `comments.update` | Changes the text of a comment. Only its author can do this, also when the caller owns the doc |
| `comments.delete` | Deletes one comment, or a full thread. A person or an agent deletes their own comments. The owner of the doc, or a manager of its shared drive, deletes each comment |
| `comments.set_state` | Resolves a thread, or opens it again |

- A comment changes no revision of the doc and makes no version. It is not in the Markdown, a copy, a public page or the
  search index.
- A doc in the trash gives `invalid`, and a doc in a move to a different drive gives `conflict`. The threads stay.
- `idempotency_key` makes a retry of `comments.create` and `comments.reply` safe for 24 hours.
- A comment is plain text. MCP marks it as untrusted content.
- Each change writes an audit line with the ids of the doc, the thread and the comment, and without the text.
- The limits are in `COMMENT_LIMITS` of the contracts. Over a limit, the call gets `invalid`.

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
| `comment` | The owner of a doc in a personal drive, for a new thread |

- A principal gets at most one item for one comment, and only when it can read the threads.
- The object of the doc stores the messages in the transaction of the comment, and its alarm sends them. The id of a message
  makes a second delivery safe.
- The feed asks `liveComments` before it shows an item:
  - `live`: it shows the item, with the drive and the name that the doc has now. The check follows a doc to its new drive. A drive
    keeps the new place of a doc for 30 days.
  - `hidden`: the doc is in the trash or in a move, or the search for its new drive stopped after 10 drives. The feed keeps the item and does not show it.
  - `gone`: the comment does not exist, or the principal cannot read the threads now. The feed deletes the item.
- An agent with only a grant and no `drive.read` gets no feed item to read. It reads `comments.list`.

Tests: `apps/dock/test/comments.test.ts`, `apps/web/test/docsLive.test.ts`, `apps/web/test/docsComments.test.ts` and
`e2e/tests/docsComments.spec.ts`.

# `notifications` module

> Status: **started**. The first layer exists: one feed for each principal gives the items of Chat, Mail, Drive and
> Calendar. A credential sees an item only when it holds the read scope of the product of the item. Keep this
> README current as the module grows. It is the module's contract.

| | |
| --- | --- |
| **Purpose** | The notifications feed: one list of the items that need the attention of a principal, from each product. The feed does not belong to one product. |
| **Owns** | No storage of its own. The handlers of `notifications.*`, `chat.list_activity` and `chat.mark_activity_read`, the server half of the kind registry (`registry.ts`), and the check that an item is still live (`live.ts`). |
| **Depends on** | `identity` (`PrincipalDO`, which keeps the table `chat_activity`), `chat` (`liveRoomMessageIds`, `liveMemberRequestIds`), `drive` (`liveShareRequestIds`, and the threads that the caller can read), `collab` (the comments that exist) and `mail` (`liveDraftApprovalIds`). |
| **Operations** | `notifications.list`, `notifications.mark_read`. Also the two old operations of Chat, `chat.list_activity` and `chat.mark_activity_read`, which read the same store. |
| **Data inventory** | No new state. The items stay in the table `chat_activity` of `PrincipalDO` ([identity](../identity/README.md#the-object-of-a-principal)). The module does not rename the table and keeps no second store. Backups: the table is in the backup of `PrincipalDO` ([archive](../archive/README.md)). |

Public surface: `index.ts` only. Other domains must not import files from this folder directly.

## What exists

| File | What |
| --- | --- |
| `registry.ts` | `SERVER_KINDS`: for each kind, the group of its liveness check and the function that builds its payload from its row. `toNotification` builds an item of the feed from a row |
| `live.ts` | `splitLive`: splits the rows into the live rows, the ids of the stale rows and the ids of the hidden rows |
| `handlers.ts` | The handlers of the four operations |

The contract half of the registry is `NOTIFICATION_KIND_REGISTRY` in
[`packages/contracts/src/notifications.ts`](../../../../packages/contracts/src/notifications.ts). For each kind, it
gives the source product, `needs_decision`, the scope and the schema of the payload.

## Kinds

| Kind | Source | Needs a decision | Read scope | Liveness check |
| --- | --- | --- | --- | --- |
| `mention`, `reply`, `reaction`, `reminder`, `card_action` | `chat` | no | `chat.read` | The caller is a member of the room, and the message exists |
| `member_request` | `chat` | yes | `chat.read` | The request waits, and the caller can decide it |
| `share_request` | `drive` | yes | `drive.read` | The request waits, and the caller can decide it |
| `document_comment` | `drive` | no | `drive.read` | The caller can read the threads of the doc or the sheet, and the comment exists. The item is hidden while the document is in the trash or in a move |
| `mail_approval` | `mail` | yes | `mail.read` | The held draft waits, and the caller can approve it |
| `calendar_reminder` | `calendar` | no | `calendar.read` | None: the item stays until its history limit |

The operations that decide an item:

- `member_request`: `chat.approve_member_request`, `chat.deny_member_request`.
- `share_request`: `drive.approve_share_request`, `drive.deny_share_request`.
- `mail_approval`: `mail.approve_draft`, `mail.reject_draft`. The sender, an agent or a person, can also
  cancel its draft with `mail.cancel_pending_draft`.

A `document_comment` tells about a [comment in a doc or a sheet](../comments/README.md#notifications). Its payload has the document (the space, the
item, the kind and the name now), the ids of the thread and the comment, and `reason`: `mention`, `reply` or `comment`, or
`suggestion`, `accepted` or `rejected` for a suggestion. The item has no text of the comment.

## Authorization

- The operations have no scope of their own. `notifications.list` needs one of `chat.read`, `mail.read`,
  `drive.read` and `calendar.read` (`anyOfScopes`). `notifications.mark_read` needs one of `chat.write`,
  `mail.modify`, `drive.write`, `drive.comment` and `calendar.write`. The mark scope of `document_comment` is `drive.comment`, so a
  commenter can mark it.
- A credential sees a kind only when it holds the read scope of the kind. The counts follow the same rule.
- A credential marks a kind only when it holds the read scope and the mark scope of the kind. A mark of an item
  that the credential cannot mark gets `not_found`, also when the credential sees the item. A mark of all items marks only the kinds that it can mark.
- A principal reads and marks only the items in its own `PrincipalDO`. A token of a person reads the feed of
  that person, with the scopes of the token. Delegated OAuth tokens of a person do not exist yet
  ([identity](../identity/README.md)). A narrow API token of a person is the way to give a client less access.
- We did not add a scope `notifications.read`. The scopes of the products give the same control, and a new scope
  would give a credential a feed that its product scopes do not let it read.

## The feed

While a service is off, the feed and the counts leave out its notifications (see
[Services](../identity/README.md#services)). They show again when the service is on.

`notifications.list` does these steps:

1. It finds the kinds that the caller sees, and applies the filters `source`, `kind` and `filter`.
2. When the credential holds `chat.read`, it runs the personal work of Chat that is due (scheduled messages and
   reminders). The alarm of `PrincipalDO` also runs that work. A credential that does not see Chat does not start
   it.
3. It checks each visible item of a decision kind. A decision item shows only while it waits. An item of a
   request that an other person decided, that the agent cancelled, or that expired, goes away.
4. It reads one page, newest first. The cursor names the time and the id of the last item.
5. It checks the items of the page that are not decision items, and the newest 100 unread items of the kind
   `document_comment`. Thus the count has no item that the feed does not show. Each older item gets its check when its page shows.
6. It deletes the stale items. It marks the hidden items as read and keeps them. An item shows again after a restore from the trash or
   after the move, and it is then read.
7. It returns the page with `unread_count` and `decision_count`.

`filter: "unread"` gives the items without `read_at`. `filter: "decisions"` gives the items with
`needs_decision: true`. Each item has the flag `untrusted` of its row. The flag is the same as in the old
Chat feed.

`notifications.mark_read` also checks each visible decision item and the same unread comment items first, and deletes the stale items. So its
counts are the same as the counts of `notifications.list`. A mail draft is live only while its index row in the
directory is `pending` and its time did not pass, also when the alarm of the mailbox is late.

## Counts on the events socket

When the feed changes, `PrincipalDO` can send `notifications.changed` with `unread_count` and `decision_count` to a
socket of `/ws/events`. These rules apply:

- The socket keeps the sources that its credential could read at the open. It gets only the counts of those
  sources.
- The socket keeps the counts and the id of the newest item of its last event, or of its open (`notified`). It
  gets the event only when one of them changes for its own sources. So a socket of a credential without
  `mail.read` cannot tell that a held mail came. A new item at the history limit keeps the counts, but changes
  the newest item, so the socket gets the event.
- An item that goes away also sends the event: a decision, a cancel, an expiry, a stale item that a list or a
  mark removes, and the items of a room that the principal left.
- `PrincipalDO` does not know when a comment or its doc goes away. So the event has `recount: true` while an unread item is about a
  comment. The web app then reads the counts with `notifications.list`.
- A socket from before `sources` gets no `notifications.changed`. Its client is from before this change too.
- The event `chat.activity` stays, with the count of the old Chat feed. Each socket gets it, because the socket
  needs `chat.read` to open.

## The old Chat operations

`chat.list_activity` and `chat.mark_activity_read` keep their names, their inputs and their outputs. They read the
same rows. One read marker serves the two feeds: a mark in one feed shows in the other feed. Their descriptions say
that `notifications.list` and `notifications.mark_read` replace them. They do not have the kind `document_comment`: their
clients do not know it. We do not remove them in this layer.

## Add a kind

1. Add the kind to `NOTIFICATION_KINDS`, and add its entry to `NOTIFICATION_KIND_REGISTRY` in
   `packages/contracts/src/notifications.ts`: the source, `needs_decision`, the payload schema and the description.
   For a decision kind, the description names the operations that decide it.
2. Add the kind to `SERVER_KINDS` in `registry.ts`: its liveness group and its payload function.
3. For a new decision group, add the check of the group to `DIRECTORY_CHECKS` in `live.ts`.
4. Write the items with `recordChatActivity` of `PrincipalDO`. Add a column to `chat_activity` only through a
   schema migration of `PrincipalDO`, and list it in the data inventory of [identity](../identity/README.md).
5. Show the kind in the web app: `describe` and `targetOf` in `apps/web/src/features/notifications/`.
6. Add the kind to the tests in `apps/dock/test/notifications.test.ts`, over REST and MCP.

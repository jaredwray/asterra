# `identity` module

> Status: **started**. The directory, team mailboxes, the delegates of the mailbox of a person, API tokens with an optional lifetime, service accounts with their activity log, OAuth for agents, sign-in with a password and optional two-step
> verification (TOTP), sign-in with a [passkey](#passkeys), invite links for new people, browser sessions for humans and first-run setup exist. Delegated OAuth tokens for humans, groups and the audit log in R2 are not built
> yet. Keep this README current as the module grows. It is the module's contract.

| | |
| --- | --- |
| **Purpose** | Principals (humans, agents, service accounts, groups), directory, passkeys, sessions, API tokens, OAuth authorization server, `client_credentials`, authorization (`authorize()`), agent policies, audit log, `PrincipalDO`. |
| **Owns** | D1 `directory` tables, except `chat_rooms`, `chat_members`, `chat_custom_emoji`, `chat_incoming_webhooks`, `chat_slash_commands`, `chat_member_requests` (`chat`), `drive_share_requests` (`drive`) and `webhooks` and `chat_webhooks` (`webhooks`). `PrincipalDO` owns the Chat state, personal Chat views (activity, sections, saved messages, drafts, scheduled messages, reminders), notification settings and events sockets of each principal. Later: R2 `audit`. |
| **Depends on** | `platform`. |
| **Operations** | `chat.get_presence`, `chat.set_status`, `account.whoami`, `account.list_api_keys`, `account.create_api_key`, `account.revoke_api_key`, `account.rotate_api_key`, `account.end_api_key_rotation`, `account.set_password`, `account.create_totp_secret`, `account.enable_totp`, `account.disable_totp`, `account.list_passkeys`, `account.create_passkey_options`, `account.add_passkey`, `account.rename_passkey`, `account.remove_passkey`, `directory.list_principals`, `directory.get_principals`, `directory.create_principal`, `directory.create_invite`, `directory.get_session_settings`, `directory.update_session_settings`, `directory.get_offline_settings`, `directory.update_offline_settings`, `directory.get_service_settings`, `directory.update_service_settings`, `directory.get_sign_in_settings`, `directory.update_sign_in_settings`, `directory.update_agent_policy`, `directory.update_agent_mail_approval`, `directory.update_agent_suggestions`, `directory.update_principal`, `directory.archive_principal`, `directory.restore_principal`, `directory.delete_principal`, `directory.list_mail_domains`, `directory.check_address`, `directory.add_mail_domain`, `directory.remove_mail_domain`, `directory.list_team_mailboxes`, `directory.create_team_mailbox`, `directory.update_team_mailbox`, `directory.add_team_mailbox_member`, `directory.remove_team_mailbox_member`, `directory.set_team_mailbox_access`, `directory.list_mailbox_aliases`, `directory.add_mailbox_alias`, `directory.remove_mailbox_alias`, `directory.create_service_account`, `directory.list_service_account_activity`, `directory.get_member_access`, `directory.get_agent_access`, `oauth.get_authorization`, `oauth.approve_authorization`, `oauth.deny_authorization`, `oauth.list_grants`, `oauth.revoke_grant` |
| **Data inventory** | D1 `directory`: `principals` (with `password_hash`, `totp_secret`, `totp_pending_secret`, `totp_last_step`, `sign_in_failures`, `sign_in_locked_until`, `chat_online_until`, `chat_active_until`, `chat_status_json`, `archived_at`, `deleted_at`, `erased_at` (migration `0059`: the time at which the erase layer erased the data of a deleted principal; nothing writes it before that layer, and an undelete refuses a row with it), and the name aliases of a Chat mention `alias_first`, `alias_full` and `aliases_set`, and the name in the form of a search `name_folded`, which come from the display name, and `service`, `description` and `created_by` of [service accounts](#service-accounts), and the `agent_scopes` of each agent and service account, which apply only to its own mailbox, its own drive, its own calendar, the meetings that it hosts and the actions without a resource, and which nothing writes after the creation of the account (migration `0043` adds the Meet scopes to the accounts from before), and `access_version`, which the Worker does not read or write, and which a later migration removes (jaredwray/soldock#211), see [Access of an agent](#access-of-an-agent); migration `0034` removed the columns `agent_resources`, `service_scopes` and `service_resources`), `addresses` (a row with `is_primary = 0` is an alias of the own mailbox of the principal, see [Mailbox aliases](#mailbox-aliases)), `api_keys` (with `expires_at`, `description` and `revoked_by`, and for a rotation `prev_key_hash`, `prev_expires_at`, `rotation`, `rotated_at` and `rotated_by`, `expiry_notice_at` for the notice before a token ends, `scopes`, which the Worker reads only for a key of a person since migration `0027`, and `resources`, which is not read since migration `0026`), `sessions` (the SHA-256 of the cookie, the person, the sign-in time `created_at`, and the end `expires_at`, which each use moves; see [Session lifetime](#session-lifetime)), `session_settings` (one row: the absolute limit of a session in days `max_days`, or NULL; migration `0057`), `offline_settings` (one row: `offline`, `off` or `app`, and the time of the last change `updated_at`; migration `0061`, see [Offline setting](#offline-setting)), `service_settings` (one row: `mail`, `calendar`, `chat`, `meet` and `drive`, 1 for on and 0 for off, and the time of the last change `updated_at`; migration `0065`, see [Services](#services)), `sign_in_settings` (one row: `passkey_starts_per_minute`, and the time of the last change `updated_at`; migration `0069`, see [the limit of passkey sign-ins](#the-limit-of-passkey-sign-ins)), `comment_settings` (one row: `agents_accept`, 1 for on and 0 for off, and the time of the last change `updated_at`; migration `0071`, see [the setting of suggestions](#the-setting-of-suggestions)), `invites` (the invite link of a person without a password: the SHA-256 of the secret, the person, who made it, and its end; at most one for each person; migration `0035`, see [Invite links](#invite-links)), `passkeys` (the credential id, the public key, the algorithm, the counter `sign_count`, the name, the person, the `kind`, and the time of the last sign-in; no secret; migrations `0066` and `0067`, see [Passkeys](#passkeys)), `passkey_challenges` (the SHA-256 of each challenge that waits, with its person, its session and its end; migration `0066`), `setup_lock`, `mail_domains`, `team_mailboxes` (name, address, creator, and the access of the organization: `everyone_scopes`, `open_to_agents` and `open_to_service_accounts`, migration `0063`), `team_mailbox_members` (mailbox, principal, who added the member, and `scopes`: what the member can do in the mailbox; migration `0033` narrowed the scopes of each agent member), `team_mailbox_aliases` (the aliases of team mailboxes: address, mailbox, creator and time; migration `0040`, see [Mailbox aliases](#mailbox-aliases)), `mailbox_delegates` (the person who owns the mailbox, the delegate, `scopes`: what the delegate can do in the mailbox, and the time of the grant; migration `0037`, see [Mailbox delegates](#mailbox-delegates)), the columns of [the approval rule of a mailbox](#the-approval-rule-of-a-mailbox) (migration `0058`): `mail_approval`, `approved_recipients` and `auto_cc` of `principals`, the column `accept_suggestions` of `principals` (NULL for the default; migration `0071`), and `approval` and `approved_recipients` of `mailbox_delegates` and of `team_mailbox_members`, `oauth_clients` (registered MCP clients: name, URI, redirect URIs), `oauth_requests` (authorization requests: client, redirect URI, state, PKCE challenge, requested scopes, approval, code hash, the grant that the code made, and `granted_scopes`, which is not read since migration `0027`), `oauth_grants` (approved connections: client, principal, approver, hashes of the access token and of the current, previous and consumed refresh tokens, and `scopes`, which is not read since migration `0027`) ([`migrations/`](../../migrations/)). A server must read the TOTP secrets to check a code, so D1 keeps them in a form that the Worker can read. They are sealed with the Worker secret `ENCRYPTION_KEY` to the id of the principal (`sealSecret` of [`platform`](../platform/README.md#secrets-at-rest)), so a secret that SQL copies to a different person does not open. Without the key, `account.create_totp_secret` fails with `unavailable`: D1 never holds a TOTP secret as plaintext. When a sealed secret does not open, the Worker refuses the sign-in of that person, and a password alone never signs in. An owner or an admin then turns off two-step verification for the person. Unused and empty since migration `0004`, kept for the Worker from before it: `principals.sign_in_email` and `sign_in_codes`. A later migration removes them. `PrincipalDO` (one for each principal, keyed by the principal id): tables `chat_rooms`, `chat_threads`, `chat_addressed`, `chat_activity` (with `subject_json`: the account to add or to share with, for an item of the kind `member_request` or `share_request`, and `item_json`: the Drive item, for an item of the kind `share_request`), `chat_sections`, `chat_section_rooms`, `chat_saved_messages`, `chat_drafts`, `chat_scheduled_messages`, `chat_reminders`, `chat_notification_levels`, `chat_push_devices`, and `chat_notification_sounds` (see [The object of a principal](#the-object-of-a-principal)), table `service_activity` (the activity log of a service account: at most 10,000 calls, at most 1,000 membership changes by members, its admin changes, and 90 days, see [Service accounts](#service-accounts)), table `meta` (schema version, the owner id in `presence_principal`, `chat_seeded` after the first fill, and `chat_threads_filled` after the first fill of the threads), and the hibernatable sockets of `/ws/events` (not in the database: each keeps the reference to its credential, the time of its open and of its last check, its latest activity report, `calendar` when its credential held `calendar.read`, and `sources`: the products whose read scope its credential held, and `notified` with `notifiedSend`: the counts of its last `notifications.changed` and the id of that send; no backup). Backups: the D1 tables are in the backup of the directory, without `sessions`, `setup_lock`, `sign_in_codes`, `oauth_requests` and `passkey_challenges`. `PRINCIPAL_BACKUP_TABLES` in `principal.ts` copies each table of `PrincipalDO`. Only the rebuild of a lost instance restores a principal ([archive](../archive/README.md#how-a-rebuild-works)). The rebuild makes the triggers of the migrations of `PrincipalDO` after the rows (`MIGRATION_TRIGGERS`), and marks each scheduled message that was due as failed. |

Public surface: `index.ts` only. Other domains must not import files from this folder directly.

The D1 database also holds `chat_rooms` and `chat_members`. They belong to the
[`chat`](../chat/README.md) module. A fresh start of the directory drops them and makes them again.
The same applies to `chat_member_requests` (migration `0030`): see
[Where an agent can act](#where-an-agent-can-act). The table `mail_settings` (migration `0031`) belongs to
the [`mail`](../mail/README.md#the-screener) module. It holds the default of the Screener. A fresh start
of the directory drops it and replays `0031`, so the default is off again. The same applies to
`drive_share_requests` (migration `0032`), which belongs to the [`drive`](../drive/README.md#data-inventory)
module. It also applies to `chat_push_settings` (migration `0039`), which belongs to the
[`chat`](../chat/README.md#web-push-settings) module. It holds the Web Push settings and the VAPID key pair.
A fresh start drops it and replays `0039`, so the key pair is gone. Push is off, unless the deprecated
Worker secrets `VAPID_*` are still set.
`mailboxOwnerKind` (`team-mailboxes.ts`) tells the `mail` module who owns a mailbox: a team, a person
or an agent. The Screener never applies to the mailbox of an agent.

## The object of a principal

`PrincipalDO` (`principal.ts`) is one Durable Object for each person and each agent. The principal id
names it, with the binding `PRINCIPAL`. It holds the state of the principal that other objects send
to it, so a list of that state reads one object and not the directory.

- The table `chat_rooms` has one row for each room of the principal. A row has the state of the room for the principal: the read marker, the unread count,
  the mention count and the star. Each `ChatRoomDO` sends the state of its room to the objects of its members. The
  [`chat`](../chat/README.md#the-state-of-a-principal) module has the rules of the delivery.
- The table `chat_threads` has the threads that the principal follows: one row for each thread, with
  its room, the time of its newest reply and its unread count. Each state of a room has the followed
  threads of that room (at most 50, `THREADS_PER_ROOM`). A kept state replaces the rows of its room,
  and a state without the room removes them. A state that changes no thread writes nothing. A state
  without `threads` (from a room on an older version) keeps the rows.
- `listChatThreads` reads them for `chat.list_threads`, with the newest reply first, and only for the
  joined rooms. It reads `chat_threads` first, in the order of the index `chat_threads_recent`, or of the
  partial index `chat_threads_unread` for the unread filter, and seeks to the cursor.
- `chat_rooms.threads_known` is 1 for a room that sent its threads. The first fill of the threads
  (`threadFill`, `fillChatThreads`) asks the other joined rooms one time, then records `chat_threads_filled`
  in `meta`.
- `chatRoomRefs` returns each joined room with its kind, its name and the other member of a direct
  message. `chat.search_messages` reads it: the search index of Chat searches these rooms only
  ([`chat`](../chat/README.md#search-across-rooms)).
- The table `chat_addressed` has the newest change of each joined room that is for the principal: a
  message in a direct message, a mention, a reply in a followed thread, or a delete of its message by
  a different member. Each state of a room has that change (`addressed`), or null. The object keeps a
  change only when its version is higher than the version of the kept change. A state with null, and
  a state without the room, remove the row. A state without `addressed` (from a room on an older
  version) keeps the row. `listChatAddressed` reads the rows for `chat.list_addressed`, with the
  newest change first, in the order of the index `chat_addressed_recent`.
- The table `chat_activity` has the activity items of the principal. `recordChatActivity` checks that
  the principal is in the room of an item. An item of the kind `member_request` gets no such check. The
  person who decides a [request of an agent](../chat/README.md#a-request-of-an-agent-to-add-an-agent) is
  usually not a member of the room. The column `subject_json` has the account to add, and null for each
  other kind.
- An item of the kind `share_request` gets no such check either. It is a
  [request of an agent to share a Drive item](../drive/README.md#a-request-of-an-agent-to-share-an-item),
  and it has no room: its `room_id` is empty. `subject_json` has the account to share with. The column
  `item_json` has the item: the space id, the item id, the name and the role. It is null for each other
  kind.
- An item of the kind `mail_approval` gets no such check, and has no room. It is mail of an agent or a
  person that waits for the approval of the person ([pending drafts](../mail/README.md#pending-drafts)). The column `draft_json`
  has the id of the draft and its mailbox. It is null for each other kind.
- An item of the kind `calendar_reminder` gets no such check either. It is a
  [reminder of Calendar](../calendar/README.md#reminders), and it has no room. `recordCalendarReminder`
  adds it, with the id of the reminder as the idempotency key. The column `event_json` has the event id,
  the occurrence id, the title, the start and the minutes. It is null for each other kind. The method
  returns the push devices of the principal, or none during the quiet hours. `calendarPushTarget` checks
  the device, its credential, the quiet hours and the Activity item before each push. The item has content
  of the calendar: `listChatActivity` leaves it out when the credential of the call does not hold
  `calendar.read`, and only a socket whose credential held `calendar.read` at the open gets the
  `calendar.reminder` event.
- An item of the kind `document_comment` gets no such check, and has no room. It tells about a
  [comment in a doc](../comments/README.md#notifications). The column `comment_json` has the drive and the id of the doc, the ids of the
  thread and the comment, and the reason. It is null for each other kind. The item has no text of the comment. `listChatActivity`
  does not return it.
- The table `chat_activity` is also the store of the notifications feed
  ([`notifications`](../notifications/README.md)). The methods `listNotifications`, `notificationCounts`,
  `notificationRefs`, `deleteNotifications`, `hideNotifications` and `markNotificationsRead` take the kinds that the credential can
  read, so the object never gives an item of a different product. `listChatActivity` and `markChatActivityRead`
  read the same rows, with the same `read_at`.
- When the feed changes, the object sends `notifications.changed` with the new counts. Each socket of
  `/ws/events` keeps `sources`: the products whose read scope its credential held at the open. It also keeps
  `notified`: the counts of its last event or of its open. The object sends the event to a socket only when the
  counts of its sources change ([`notifications`](../notifications/README.md#counts-on-the-events-socket)). A
  socket from before `sources` gets no such event.
- `CHAT_ACTIVITY_ITEM_MIGRATION` (`chat-personal.ts`) adds the column `item_json` with
  `ALTER TABLE … ADD COLUMN`. The rows stay, and each row from before gets null.
- `CHAT_ACTIVITY_COMMENT_MIGRATION` adds the column `comment_json` in the same way.
- `CHAT_ACTIVITY_SUBJECT_MIGRATION` (`chat-personal.ts`) makes the table `chat_activity` again with the
  column `subject_json`, and copies each row. The new table has no `CHECK` of the kind: SQLite cannot
  change a `CHECK`, and the contracts name the kinds.
- `applyChatRoomStates` keeps a state only when its stamp is higher than the stamp of the kept state.
  So the order of two deliveries does not matter, and a second delivery changes nothing.
- The object has no operation of its own. Its methods check no access: only the Worker and other
  objects call them. A handler and the events socket call the object of their caller only. The object
  checks the credentials of its sockets (see below).
- The data of the object stays when its principal is deleted. Nobody can read it, because only a
  credential of the principal reads it.
- `chat_notification_levels` stores one override for each room with a selected level. The room sends the id of the current membership with its state.
  A removal or a different membership id clears the override. The first id from a room binds an override from an earlier release.
- The `chat_notifications` key in `meta` holds the default level, the sound setting, and the daily quiet hours with their time zone.
- The `chat_unread` key in `meta` holds the sum of the unread counts from the rooms. The migration uses the rooms already in the object.
  An insert or update of a room adjusts this total in the same transaction.
- `chat_push_devices` holds each push endpoint, its encryption keys, the registration time, and the credential that registered it.
  A changed registration gets a new identifier. A retry checks the registration and its credential before delivery.
  The column `kind` is `web_push` or `socket`. A `socket` row is a device of the Asterra app: its endpoint is
  `socket:<device_id>`, and it has no keys. A CHECK ties the keys to the kind. The migration of the object
  rebuilds the table and keeps each old row as `web_push`
  ([Chat › The socket transport](../chat/README.md#the-socket-transport-the-asterra-app)).
- `chat_notification_sounds` records recent messages that sent a sound event. Its `foreground_devices` field lists the registered devices whose credential had an active socket for that event. A retry uses the same list.
- Later layers add agent counters.

### The events socket

A principal can open a WebSocket to its own object: `GET /ws/events` with an upgrade
(`events-socket.ts`). The object sends each change of the state of the principal to its sockets
after the write. A socket whose credential check is due gets it after that check. `EVENTS_SOCKET_PATH`, `PrincipalEvent` and `EVENTS_SOCKET_CLOSE` of the contracts are the
contract of the socket.

| Event | When | Fields |
| --- | --- | --- |
| `hello` | The first event of a socket | `protocol`. The client then calls `chat.list_rooms`, to get what changed while it had no socket |
| `chat.room` | The object kept a new state of a joined room | `room`: the room as `chat.list_rooms` returns it |
| `chat.room_removed` | The principal is not a member of the room now | `room_id` |
| `chat.unread` | The total unread count changed | `unread_count`. Clients that report their activity receive this event |
| `chat.notification` | A recent message meets the notification level, sound setting, and quiet hours | `room_id`, `message_id`, and optional parent as `parent_id` |
| `chat.threads` | The object kept a state that changed the followed threads of a room: a new reply, a read marker, a follow or a stop | `room_id`. The client calls `chat.list_threads` again |
| `chat.addressed` | The object kept a newer change of a room that is for the principal | `room_id`, and the fields of an entry of `chat.list_addressed` without the room: `event`, `reason`, `message_id`, `parent_id`, `author_id`, `version` and `at`. No message text: the object stores none. The MCP feed of `chat.addressed` adds the text from the room |
| `chat.activity` | The object kept a new activity item (mention, reply, reaction, card action, or fired reminder) | `unread_count`. The client refreshes `chat.list_activity` |
| `notifications.changed` | The notifications feed changed: a new item, a mark, or a delete of a stale item | `unread_count` and `decision_count`, for the sources of the socket only, and `recount` while an unread item is about a comment. The client refreshes `notifications.list` ([`notifications`](../notifications/README.md#counts-on-the-events-socket)) |
| `chat.reminder` | A scheduled reminder fired | `reminder_id`, `room_id`, `message_id`, and `note` |
| `chat.draft` | A synced draft changed or was deleted | `room_id` and `parent_id` |
| `chat.scheduled` | A scheduled message was created, updated, sent, or failed | `scheduled_id` and `room_id` |
| `chat.sections` | Custom sidebar sections changed | None. The client refreshes `chat.list_sections` |
| `calendar.changed` | The calendar of the principal has new changes. Only a socket whose credential held `calendar.read` at the open gets it, and never an MCP resource feed | `calendar_id`. The client reads `calendar.list_changes` from its cursor ([Calendar changes](../calendar/README.md#changes)) |

- A client can send a `chat.activity` report on its own socket. An MCP resource feed takes no reports.
  The runtime answers the text `ping` with `pong`. Other client messages close the socket with code `1008`.
- A state that the object does not keep (the same stamp, or a lower one) sends no event. A state
  without the room sends `chat.room_removed` only for a room that was joined before.
- A write of a state does not wait for the sockets. So a change of a room never waits for the
  credential check of a socket, and a failure of an event never fails the write.
- The object accepts the socket with `acceptWebSocket`, so it can sleep while its sockets wait.
- The Worker authenticates the request as REST does: a bearer token, or the session cookie. A
  session needs the `Origin` of this host. The credential must be able to call `chat.list_rooms`
  (the scope `chat.read`), because each event now is Chat. A later event type adds its own check.
- The socket ends in the object of the principal of the credential, and nowhere else.
- Each state of a room has its newest change for the principal again. Only a change with a higher
  version sends `chat.addressed`. So a message that is not for the principal sends `chat.room`
  only. The changes of one room in one state send one `chat.addressed`, with the newest change.
- One principal has at most 20 sockets (`EVENTS_LIMITS.socketsPerPrincipal`), with the feeds of its
  MCP streams (the resources `chat.rooms` and `chat.addressed`). At the limit, a new socket closes the oldest socket that
  is not a feed with `4002` (`replaced`). The object never closes a feed for this, because the end
  of one feed ends its stream. At the limit, a new feed is refused, and so is a socket when each
  socket is a feed.
- The access rules after the open are the rules of the room socket
  ([`chat`](../chat/README.md#access-after-the-open)): a check of all credentials of the sockets
  with one D1 query, before an event, when the last check is 60 seconds old or more; `4003`
  (`ended`) for a credential that stopped; `4001` (`reconnect`) at the next event after one hour, for
  an OAuth access token that stopped while its connection works, and when the check fails.
  The presence alarm also checks the credentials before it renews the online state.
- Known limit: the limit of 20 sockets is for all credentials of the principal together. A token or an
  OAuth client of the principal can open 20 sockets, and so close the sockets of the browser tabs
  of its person. The room socket has the same rule for each member.
- A new socket starts without a check of the object. Its first check starts at the accept, and an
  event waits for it. So a sign-out or a revoke between the check of the Worker and the accept
  closes the socket too, and only `hello` reaches it.
- A sign-out, `account.revoke_api_key` and `oauth.revoke_grant` close the sockets of that
  credential at once with `4003` (`endEventSockets`). A tab learns of its sign-out this way, because
  it does not poll while its socket is live. If that call fails, the check closes the socket.
- Known limit: other ends of a credential reach the socket only with the check, at most 60 seconds
  after its last check: the end of a session by a limit, a new password that ends the other sessions, and
  a principal that is archived or deleted. The room socket has this limit for each end.
- The log line `events socket opened` has the principal and the kind of the credential.

### Presence and the visible room

Each events socket can send a small JSON report. Set `type` to `chat.activity`. Set `active` to true
while the person uses the app. Set `room_id` to the room that the device shows, or null when it shows
no room. A hidden tab sends null. Send a report after each change and every 30 seconds.

The object keeps the latest report in the socket attachment. A report expires after 90 seconds.
A device suppresses pushes only while its report is active, current, and names the room.
A focused tab that reports away still permits a push. This check uses no directory read.
A live sound needs an active device with a current report and a socket that opened before the post.
A push can defer to the foreground sound only when its own device qualified and still has an active socket.

The object groups socket changes for 10 seconds. Its alarm checks the open sockets and writes two
expiry times to the directory row of its principal. One active socket makes the principal active.
An open socket without recent activity makes the principal away. No open socket makes the principal offline.
The alarm renews the online state every 60 seconds while a socket stays open. The state expires
after 90 seconds if a renewal fails.

Call `chat.get_presence` with the IDs that the client shows. One read accepts up to 50 IDs.
The read uses the primary key for each ID. It omits deleted and archived principals.
The web client reads changes in groups every 10 seconds. Room joins send no presence list.

Call `chat.set_status` to set or clear the text, emoji and optional end time of your own status.
The directory stores these fields in `chat_status_json`. Each read checks the end time, even for an offline principal.

## Principals

- A **human** has an organization role: `owner`, `admin` or `member`. First-run setup creates the
  only owner.
- A human signs in to the web app with their Asterra address and a **password**. Two-step
  verification with a TOTP code from an authenticator app is optional. Only `account.whoami` shows
  the sign-in state (`sign_in.password_set`, `sign_in.totp_enabled`), to its owner. A `CHECK` in D1
  stops an agent from having a password or a TOTP secret. Agents never sign in to the web app.
- An **agent** has a human **sponsor** and an **outbound policy**: `internal-only` (the default),
  `allowlist` (domains and addresses) or `any`. The policy also limits the hosts of the webhooks
  that the agent creates: `any` allows each host, `allowlist` allows a host that is a domain entry,
  and `internal-only` allows no webhook ([`mail`](../mail/README.md#webhooks)). The same rule
  limits the web addresses that the agent imports an image from
  ([`docs`](../docs/README.md#an-image-from-a-web-address)).
- An agent holds its **scopes**. Each API token and each OAuth connection of the agent has them, and has
  none of its own. A token of a person keeps its own scopes.
  [Access of an agent](#access-of-an-agent) has the rules.
- An agent reaches its own mailbox, its own drive and its own calendar, and each team mailbox, shared drive and room that
  it is a member of. It also reaches the mailbox of each person who lets it use that mailbox.
  [Where an agent can act](#where-an-agent-can-act) has the rules.
- A **service account** gives a script or a system access through the API. It is an agent row with
  `service = 1`, so mail, Drive and Chat apply each agent rule to it. The directory and
  `account.whoami` show the kind `service`. [Service accounts](#service-accounts) has the rules.
- `directory.create_principal` gives a new human a first password, or an invite link (`invite`) when the call
  has no `password`, and no API token. [Invite links](#invite-links) has the rules. The
  person signs in, and creates tokens in Settings with `account.create_api_key`. An owner
  or an admin can also create a token for the person, but not a token with `mail.share` or `calendar.share`
  ([Mailbox delegates](#mailbox-delegates)). A new agent needs `scopes`: the scopes of the
  agent, inside `AGENT_SCOPES`. The credential of the call must hold each one (`grantableScopes`). The
  agent gets no API token: an app connects with OAuth, or the sponsor, an owner or an admin creates a token
  with `account.create_api_key`. No new principal gets an API token: a token is a second step. A human
  with `scopes` is `invalid`. The input is strict, and it has no `limits`: a call that sends `limits`
  gets `invalid`.
- After the create, `directory.create_principal` (for a human) and `directory.create_team_mailbox` start
  the `MailboxDO` of the new mailbox (`start()`). The mailbox then copies the
  [AI defaults for new mailboxes](../ai/README.md#defaults-for-new-mailboxes) of that time. A failed start
  writes a log line and does not fail the create.
- Owners and admins can read the own mailbox of each agent (`canReadAgentMailboxes`). They cannot
  change it or send from it. The mailbox of a person stays private. The sponsor of an agent does not
  get this access. The [`mail`](../mail/README.md#agent-mailboxes) module applies the rule.
  `agentMailboxes` lists the mailboxes of the agents, and `agentMailboxFor` finds one by the agent id.
- `directory.list_principals` gives the directory in pages: the agents first, then the humans, each
  in the order of the names, then the ids. A page has 100 principals, or `limit`, at most 200
  (`DIRECTORY_LIMITS`). `next_cursor` holds the kind, the name and the id of the last principal of
  the page (`listPrincipalPage`).
  - The index `principals_directory_order` (migration `0019`) has this order. A page in the order of the
    names reads the index in its order and stops at its limit, so its read follows the limit and not the
    directory. The statement has only the conditions of the call, and its join keeps the principals
    first. One statement with a condition for each option, or an order with a `CASE`, hides the index
    from the planner: each page then reads and sorts the whole table.
  - `sponsor_id` keeps the principals of one sponsor, also its service accounts, from the index
    `principals_sponsor`. The web app asks with the kind `agent` and a limit of 1 for the admin link of a
    member (`sponsorsAgent`): "does this person sponsor an agent".
  - `query` keeps the principals whose display name or address has the text. The match is in each
    letter case of A to Z only: `lower` of SQLite changes no other letter. The handler changes only A
    to Z of the query too, so an exact copy (`Élodie`) finds it.
    - `query` also keeps the principals whose stored name in the form of a search (`name_folded`:
      lowercase, without accents, `searchFold` in the contracts) has the query in the same form. So
      `garcia` finds "María García", as the Chat `@` list folds a name. The folded query also matches
      the address.
    - A search first fills each live row without its name columns (`fillUnsetNames`): a row from
      before migration `0017` or `0018`, or a row that an earlier Worker created or filled. The
      partial index `principals_names_unset` has these rows (`aliases_set = 0` or `name_folded IS NULL`),
      so after the first fill this check reads no row. `name_folded` has its own mark (NULL), because the
      Worker of `0017` sets `aliases_set = 1` without this column.
    - `active_only: "true"` leaves out the archived principals.
    - `order: "match"` with a query puts first each principal whose address, or a word of the name,
      starts with the query, then the folded name (with no group of the agents), as the ranking of the
      Chat `@` list orders equal matches. It has one page: a cursor is refused. The
      Chat `@` list uses it, so its page of 100 has the best matches.
  - Each principal has `handle`: the handle of a mention in Chat (`mentionHandle` in
    `packages/contracts/src/mentions.ts`). It is the part of the address before the `@`, or the full
    address when a different principal has the same part or the part is a group word (`here`,
    `channel`). The count of the same part reads the index of the addresses: an address with the
    part `ada` sorts from `ada@` to `adaA`.
  - Admin, the share dialog of Drive, the webhook settings and the member dialogs of Chat read each
    page (`listAllPrincipals` of the web app), when they open. The views that ask at the same time share
    one read. Admin changes the directory, so it starts a fresh read for each load (`fresh`). The pages
    are not one snapshot, so the web app keeps the first entry of each id.
  - A view of Chat reads no whole directory. The `@` list asks for one page for each typed mention. A
    message, a profile and the members of a room use `directory.get_principals`.
- `directory.get_principals` gives principals without a list: the principal of each id in `ids`, and the
  principal that each entry of `handles` names. One call takes at most 100 ids and 100 handles
  (`DIRECTORY_LIMITS.lookupSize`). It is a read, so it is a `GET` (`/api/v1/directory/lookup`), and the
  input of a `GET` has only scalars. So `ids` and `handles` are each one text with a comma between the
  entries, of at most 4,000 characters. No id and no handle has a comma.
  - Each principal has the fields and the `handle` of `directory.list_principals` (`getDirectoryRecords`:
    one read by the ids, with the same count of a shared local part). An id of no principal and a
    deleted principal give no entry.
  - A handle is the text after the `@` of a mention in Chat: a handle, a full address or a name alias.
    `mentions` has the principal of each handle that names one. The handler reads the candidates of the
    handles (`mentionCandidates`) and applies `mentionDirectory`, as the room does for a message. So a
    client shows the same mentions as the room makes, and needs no directory.
  - The read tells nothing new: a caller with `directory.read` can list each principal.
  - The room of a Chat message reads only the principals that its mentions can name
    (`mentionCandidates`): the principals of its node ids, each address equal to a key, each principal
    with the local part of a key or of an id (the range from `ada@` to `adaA`), and each name alias
    equal to a key. One batch has these reads, each on an index, then one batch gets the principals.
    The range also finds a principal whose secondary address has that local part. This is more than
    the rules need, and it changes no answer.
  - The name aliases of a principal (`nameAliasParts` in the contracts: the first word, and the full
    name without spaces, in lowercase and without accents) are in `alias_first` and `alias_full`, with
    an index each. A rename writes them in the same statement as the name. A create writes them in the
    same transaction, with a bound update after the insert, so the insert keeps its form. A row from
    before migration `0017` has `aliases_set = 0`: SQL cannot remove accents the way the contracts do.
    `mentionCandidates` reads these rows from their partial index (not from a list of ids), and writes
    the aliases of all of them, 500 in each statement. So the first read after the migration costs about
    as much as the old read of the whole directory, one time. The write keeps a row whose name changed
    since the read: the rename wrote its aliases. A deleted principal has no address, so the read never
    finds it: the index of unset rows leaves out deleted rows, and a delete clears the aliases. A principal that the
    previous Worker creates during a deploy gets `aliases_set = 0` too. A rename of the previous Worker
    leaves both aliases as they were, so the trigger `principals_aliases_stale` sets `aliases_set = 0`.
    The rule then covers it too. A rename of this Worker that keeps both aliases fires the trigger too.
    D1 counts the write of the trigger in `meta.changes`, so `updatePrincipal` counts the rows of
    `RETURNING id`.
- Each principal has one primary address on a saved mail domain. Addresses are stored
  lowercase. Mail to `user+tag@` reaches `user@`, so a primary address cannot contain `+`. The
  [`mail`](../mail/README.md#tags) module uses the tag to apply a label.

## Change, archive and delete

Owners and admins manage the people and agents of the directory. Each operation needs
`directory.write` and accepts humans only, so an agent can never change itself or others. An admin
can act on another admin. Only the owner is out of reach, as for credentials.

- `directory.update_principal` changes the name, the role of a person (`admin` or `member`), or the
  sponsor of an agent. Only the owner changes the owner, and only the name. Nobody changes their own
  role. A role change needs a credential with every human scope, because an admin can create people
  with a session. A new sponsor must be a person who is not archived.
- `directory.archive_principal` sets `archived_at` and deletes the sessions of the principal. A
  person who sponsors an agent that is not archived cannot be archived, because the person can hold
  the tokens of the agent and act through it. Give the agent a different sponsor, or archive it, first.
  `authenticate` refuses each credential of an archived principal: a session, an API token and an
  OAuth access token. Sign-in refuses an archived person with the same `401` as a wrong password.
  An OAuth refresh and an OAuth approval for an archived agent fail. The tokens and the grants stay,
  and the mail, the drive and the chat stay. Mail to the address still arrives.
- `directory.restore_principal` clears `archived_at`. The tokens and the grants work again. The old
  sessions do not come back: the restore deletes the sessions again, and the sign-in transaction
  also checks `archived_at`, so a sign-in that races the archive leaves no session. A restore of a
  principal that is not archived changes nothing and keeps its sessions. An agent whose sponsor is
  archived cannot be restored.
- Archive, restore and delete need a credential with every human scope, so a narrow token with
  `directory.write` cannot lock people out or let them back in.
- Only the owner can undo `directory.delete_principal`, with `backups.undelete_principal`
  ([archive](../archive/README.md#undelete-a-principal)). The `principals` row stays with `deleted_at`, because
  `api_keys.created_by`, `team_mailboxes.created_by`, `team_mailbox_members.added_by` and the OAuth
  rows of other principals refer to it. One D1 transaction clears the password and the TOTP columns,
  deletes the addresses (also its aliases), the sessions, the invite link, the team mailbox memberships and the mailbox grants
  that the principal got or gave ([Mailbox delegates](#mailbox-delegates)), and revokes the tokens and the
  grants. So the address is free for a new principal, and inbound and local mail to it is refused.
  The same transaction deletes the subscriptions for that target, then the endpoints that the principal created (an endpoint that a sponsor created for it goes back to the sponsor)
  (tables `webhook_subscriptions` and `webhook_endpoints` of the [shared webhook module](../webhooks/README.md)).
  It also deletes the old rows in `webhooks` and `chat_webhooks`.
  Each record holds a signature secret that nobody can access after deletion.
  After the transaction, the Worker turns off the auto labels of the mailbox of the principal and empties
  its classifier outbox, so no mail of the deleted mailbox goes to AI Gateway
  ([auto labels](../mail/README.md#auto-labels)).
  - Each query that returns a principal joins its primary address, so a deleted principal is not in
    the directory. `unknownPrincipalIds` also leaves it out, so Drive refuses its id and leaves its
    items out of Shared with me and Starred.
  - The mailbox and the drive objects of the deleted principal stay in storage, and nobody can open
    them: a new principal with the same address gets a new id, and so new objects. An undelete
    (`identity/undelete.ts`, called by `backups.undelete_principal`) opens them again. A later layer
    erases this data and sets `erased_at`. An undelete refuses a row with `erased_at` (`conflict`), also in
    the SQL of its update. Only a rebuild from a backup brings that data back. The erase layer must keep this
    order, so that an erase and an undelete at the same time never leave half-erased data on a live principal:
    1. Set the column first: `UPDATE principals SET erased_at = ? WHERE id = ? AND deleted_at IS NOT NULL AND
       erased_at IS NULL`.
    2. Erase the objects only when that update changed the row. An undelete that committed first makes the
       update change nothing, so the erase does not start.
    3. Never clear `erased_at`.
  - After the transaction, the Worker removes the principal from at most 50 of its chat rooms, as a
    best effort. Its messages stay. `chat.admin_remove_deleted_principal` removes it from the other
    rooms. Until then, it stays in the member list of those rooms, and an undelete keeps those
    memberships. Each room of a cleanup checks the directory just before the removal, and a live
    principal keeps the room. So a cleanup that runs during an undelete stops.
- Nobody archives or deletes the owner or themselves. A person who sponsors an agent cannot be
  deleted: give the agent a different sponsor first, or delete the agent.
- The checks of the owner, of the sponsor and of a deleted principal are also in the SQL of each
  write: the change, the archive, the restore, the delete, a new agent (also through OAuth), a change
  of the access of an agent by its sponsor, and a new team mailbox member (also a first member of a new
  team mailbox). So a parallel change cannot break them.

## Service accounts

A service account is a member for a script or a system, for example a CI pipeline. It acts only through
the API, with tokens. Nobody signs in as it, and it never connects through OAuth.

- **Storage.** The directory stores it as an agent row with `service = 1` (migration `0024`). A `CHECK`
  lets only an agent row have `service = 1`. In mail, Drive and Chat it is an agent: its outbound policy
  applies to mail, it cannot be a manager of a shared drive, and its chat messages and mail show an agent
  author. A product record has no third kind yet.
- **Address.** It has a primary address on a saved mail domain, as each principal has. So it has its own
  mailbox, drive and chat, and owners and admins can add it to team mailboxes, shared drives and rooms.
  Owners and admins can read its mailbox, as they read the mailbox of an agent. They can create a token
  with `mail.read` too, so a different rule would protect nothing.
- **Who manages it.** Only owners and admins create it (`directory.create_service_account`), change it,
  set its scopes, manage its tokens and read its activity and access. A new account has no API token: an
  owner or an admin creates one in a second step (`account.create_api_key`). `created_by` records the creator. `sponsor_id`
  names the accountable person, the creator by default. Neither gives a right: a creator or a sponsor
  who is not an admin cannot list, create or revoke its tokens, change its policy, or add a webhook for
  it. An admin who becomes a member loses these rights at once.
- **Sponsor rules.** The sponsor rules of an agent apply. A person who sponsors a live service account
  cannot be archived, and a person who sponsors any service account cannot be deleted. Give it a
  different sponsor first. A service account whose sponsor is archived cannot be restored.
- **Description.** `description` says what the account is for, at most 500 characters.
  `directory.update_principal` changes it for a service account only. An empty text removes it.
- **Who reads the description and the creator.** In the directory (`directory.list_principals` and
  `directory.get_principals`), only owners and admins read `description` and `created_by`. Each other
  caller gets null for the two fields, also a service token and an agent. The operations of owners and
  admins return them, and `account.whoami` returns them for the record of the caller.
- **Scopes.** The account holds its account scopes, not its tokens, as each agent does
  (`principals.agent_scopes`). `directory.create_service_account` gives a new account each scope of
  `SERVICE_SCOPES`, and takes no `scopes` and no `limits`: a call that sends one gets `invalid`. An account
  can hold only `SERVICE_SCOPES`:
  `account.read`, `directory.read`, `mail.read`, `mail.modify`, `mail.send`, `drive.read`, `drive.comment`, `drive.write`,
  `drive.share`, `chat.read`, `chat.write`, `calendar.read`, `calendar.write`, `meet.read` and `meet.write`. It never holds `account.keys`, `directory.write` or a
  webhook scope, so it cannot widen its own access and it cannot create a webhook. Its outbound policy
  limits its mail, as for an agent. See [Access of an agent](#access-of-an-agent).
- **Where it acts.** The account reaches its own mailbox, its own drive and its own calendar, and each team mailbox,
  shared drive and room that it is a member of. The membership decides what it can do there
  ([Access of an agent](#access-of-an-agent)).
- **Tokens.** A token is an API token of the service account (`account.create_api_key` with its
  `principal_id`). It is only a credential of the account: it has no scopes of its own.
  Tokens are there for a rotation, and for more than one system that uses the account. A token has a
  label, an optional description, its creator, an optional end, and, after a revoke, who revoked it. A
  service account can have many tokens. `account.revoke_api_key` stops one token at once and closes its
  sockets. A second revoke changes nothing.
  - `account.create_api_key` refuses `scopes` for a service account and for an agent (`invalid`). A token
    of a person needs `scopes`.
  - `account.list_api_keys` shows the scopes of the account as the `scopes` of each of its tokens.
  - A new secret gives each scope of the account. So the credential that creates or rotates a token must
    hold each scope of the account (`forbidden`), as for a new token.
  - A new token stores an empty list in `api_keys.scopes`. The sign-in path does not read that column
    for an agent or a service account.
- **Operations.** The invoker gives a service account the caller kind `service`. An operation that it
  can call names `"service"` in its callers. So a new operation refuses a service account until its
  callers name it. The registry test keeps the rule: an operation names `"service"` only when it names
  `"agent"` and a service account can hold each scope it needs, and never for OAuth, webhooks or push.
- **Activity log.** The `PrincipalDO` of the service account keeps its log in table `service_activity`.
  - Each call of a token through REST or MCP adds one entry: the operation, the result (`ok`, `denied`
    or `error`), the error code, the token, the surface (`rest` or `mcp`), the resource of the input
    (`mailbox_id`, `space_id`, `room_id`, `principal_id`, `item_id` or `thread_id`, the first that the
    input has) and the request id. A call that the input
    check refused has no resource.
  - Each change by an owner or an admin adds an entry with the surface `admin`: the creation, a change,
    a policy change, an archive, a restore, a delete, a token create, a token revoke, and a team mailbox
    membership.
  - A membership change that a different principal makes for the account also adds an entry
    (`recordServiceMemberships`), with that principal as the actor: a room (create, add, remove, a new
    direct message or group message, delete, an owner that an admin assigns, an approved request of an
    agent to add the account), a shared drive (create,
    add, remove, delete), and the share of a Drive item (share, unshare, an approved request of an agent to share an item with
    the account). The room, the drive or the item
    is the resource. The surface is `admin` for an owner or an admin, and `member` for each other
    principal, for example a member who adds the account to a room. A delete reads the service accounts
    of the room or the drive from the index before the delete. A change that the account makes itself is
    its own call, with the surface `rest` or `mcp`, and adds no other entry.
  - The invoker reports each call to the `record` hook of the call context (`activityRecorder`). The
    write goes through `waitUntil`, so it never slows or fails the call. A failed write logs a warning.
  - Each 100th entry removes the calls after the newest 10,000 calls, the `member` entries after the
    newest 1,000, and the entries older than 90 days (`SERVICE_ACTIVITY_LIMITS`). The count limit of the
    calls counts calls only. A member can repeat a change, for example a share with the same role, so the
    `member` entries have their own limit. So calls and members cannot push a change by an owner or an
    admin out of the log, and a change does not take the place of a call. Only the 90 days remove an
    `admin` or a `system` entry.
  - An entry older than 90 days stays in storage until the next prune. A read leaves it out.
  - The log orders the entries by the order of the writes. So two calls close together can show their
    times out of order.
  - A token that opens the events socket (`/ws/events`) or a room socket adds one entry with the surface
    `rest`: `events.open_socket`, or `chat.open_room_socket` with the room as the resource. A feed that
    MCP `subscriptions/listen` opens to the same sockets adds the same entry with the surface `mcp`
    (`chat/watch.ts`). Only a service account gets this entry. The events on the socket add no entry.
  - A refused socket open adds the same entry with the result `denied` (for `forbidden`) or `error`, and
    the code, for example a token without `chat.read`, or a room of which the account is not a member.
  - A refused token adds `auth.refused_token` with the result `denied` and the reason as the code:
    `revoked`, `expired` or `archived` (`recordRefusedToken`, from `authenticate`). It has the surface of
    the request and the token. A secret of no token names no account, so it adds nothing. A token adds
    at most one such entry in each minute, so a script that keeps a dead token cannot push the real
    calls out of the log.
  - `directory.list_service_account_activity` reads it, the newest first, in pages with a cursor, and can
    keep the entries of one token.
  - A download under `/dl/` and an upload part under `/blob/` run their operation with the same call
    context, so they add an entry with the surface `rest`. A slash command adds an entry for itself and
    one for the operation that it runs.
  - An event of an MCP subscription or of a socket adds no entry, by design. It gives no access beyond
    the open of its feed, which is in the log, and its count would push the real calls out of the log.
- **Access.** `directory.get_member_access` returns what the account can do and reach, and its live
  tokens. Only owners and admins read it for a service account. See [Access of an agent](#access-of-an-agent).
- **Rollback.** A rollback to a Worker from before migration `0027` is not supported
  ([Access of an agent](#access-of-an-agent)).

## API tokens with an end

People, agents and service accounts all use the name "API token". The operations, the fields and the scope
keep their first names for compatibility: the `account.*_api_key` operations, `api_key`, `key_id`, `account.keys` and the table `api_keys`.
The secret keeps the prefix `sdk_`.

Each API token can have an end, also the token of a person or an agent. `account.create_api_key` takes
`expires_in_days` (1 to 730) or `expires_at` (at least 60 seconds and at most 730 days after now), not
both. Without them, the token has no end. The web app offers 1, 7, 30, 90 and 180 days, a custom date and
Never. `api_keys.expires_at` stores the end. An expired token is not authenticated (`findApiKey`), its
sockets close at the next check (`checkCredentials`), and a lasting effect that it made stops
(`credentialState`). `account.list_api_keys` shows `expires_at` and `expired`.

## Rotation of a token

`account.rotate_api_key` gives a token a new secret and returns it once. The token keeps its id, label,
description, scopes and end. It works for each token: of a person, of an agent and of a service account.
The principals that can revoke the token can rotate it, so only owners and admins rotate the token of a
service account. The new secret gives each scope of the token (for a token of an agent or a token of a
service account, each scope of the agent), so the caller must hold each one, as for a new token
(`forbidden`). A narrow token with `account.keys` cannot rotate a wider token.

- The old secret works for `overlap_minutes` more: 60 by default, at most 1,440, and 0 stops it at once.
  A script changes to the new secret in that time. `account.end_api_key_rotation` stops the old secret
  before its time. It writes an audit line and a log entry only when an old secret still worked.
- A token has one rotation at a time. A rotation while the old secret still works gets `conflict`. A
  revoked or an expired token cannot rotate (`conflict`).
- The store keeps the SHA-256 of the old secret in `prev_key_hash` until `prev_expires_at`, and counts
  the rotations in `rotation` (migration `0025`). `findApiKey` finds a token by its current secret, or by
  its old secret while the overlap lasts, and gives the number of that secret: `rotation`, or
  `rotation - 1`.
- A live connection keeps the number of its secret (`gen` in its credential reference, only when it is
  1 or more). `checkCredentials` keeps a connection of the old secret live only while the overlap lasts.
  So a socket that the old secret opened closes with `ended` at its next check after the overlap, at
  most 60 seconds later. A revoke closes the sockets of each secret at once.
- A webhook keeps the id of its token, so it keeps working after a rotation.
- A push device keeps the reference of the secret that registered it. A device of the old secret stops
  after the overlap, as a socket does.
- The old secret after its overlap is refused like each stopped token. For a service account, the log
  gets `auth.refused_token` with the code `rotated`.
- `account.list_api_keys` shows `rotated_at`, `rotated_by` and `previous_secret_expires_at` (only while
  the old secret works). The web app has **Rotate** on each live token, with a choice of when the old
  secret stops, and **Stop old secret now** during an overlap.
- Rollback: a rollback to a Worker from before migration `0027` is not supported
  ([Access of an agent](#access-of-an-agent)).

## Notice before a token ends

Seven days before a token of a service account ends (`API_KEY_LIMITS.expiryNoticeDays`), each owner and
admin gets one internal mail with the name of the account, the label of the token and its end. The
hourly cron runs the job (`runScheduled` in `src/scheduled.ts`).

- The job reads the due tokens (`dueExpiryNotices`): live tokens of service accounts that are not
  archived or deleted, that end in the next seven days, and that have no notice yet (index
  `api_keys_expiry_due`). A token whose whole lifetime was seven days or less gets no notice: its creator
  knew its end. A rotation does not change the end, so it gives no second notice.
- The recipients are the owners and admins who are not archived (`noticeRecipients`), at most 50. A
  sponsor who is a member gets none, because a member has no right to see the tokens.
- The mail goes through `deliverSystemNotice` of [`mail`](../mail/README.md#mailboxes), with a fixed
  Message-ID (`<token-expiry.{key id}@{domain}>`) and a fixed date, so its bytes are the same in each run.
- Just before the mails of a token, `isNoticeDue` reads the token again. A token that an owner or an
  admin revoked, or whose account was archived, after the first read gets no mail.
- After the mails, `markExpiryNotice` sets `api_keys.expiry_notice_at` (migration `0025`). A token gets
  the mark when each mail arrived, or when there is nobody to tell. When a mail failed, it stays without
  a mark, and the next run sends each mail again. The same bytes go again, so each mailbox keeps one
  copy. The tries stop at the end of the token, because an ended token is not due.
- One run sends at most 200 mails (`DELIVERIES_PER_RUN`), to stay inside the subrequest limit of a
  Worker. A token whose mails do not fit waits for the next run.
- The notice adds `account.token_expiry_notice` to the activity log of the account, with the surface
  `system`. The count limit of the log does not count it as a call.
- The token list of the web app shows **Expires soon** for a token that ends within seven days.

## Access of an agent

The resource decides. Each team mailbox, room and shared drive decides what an agent or a service account
can do there. The membership decides, as it does for a person. A share of a Drive item decides in the same
way, and so does the grant of a person in the own mailbox ([Mailbox delegates](#mailbox-delegates)). A service account is an agent row with `service = 1`, so the same rules apply to it. An API token or an
OAuth connection of an agent only proves its identity: it has no scopes. A token of a person keeps its own
scopes (`api_keys.scopes`). A call of a person in a team mailbox still needs the scope in the credential and
in the membership. The **Read** item below also gives the rule for the access summary of a person.

- **Why.** The settings of each resource are the one place that says what an agent can do there. A change
  applies at once to each token and each connection of the agent, and nothing on the agent changes. The page
  of the agent shows this access read only (`directory.get_member_access`).
- **The invoker.** For an agent caller, `authenticate` sets `resourceScopes` on the call context. It gives
  the scopes of a call that the resource decides (`resourceDecidedScopes` of
  [`contracts`](../../../../packages/contracts/README.md)):
  - the mail scopes for a `tmb_` mailbox;
  - the chat scopes for a call that names a room;
  - the drive scopes when each drive of the call is a drive of a different principal or a shared drive;
  - the read scope of the lists of the own resources: `mail.list_mailboxes`, the joined and starred views
    of `chat.list_rooms`, and `drive.list_shared_drives`.

  The invoker adds them to the account scopes for the scope check. The handler and the object of the
  resource then check the membership or the share, as for a person. The check reads the raw input and
  fails closed: an absent field names the own mailbox or the own drive.
- **Calls that the resource does not decide.** The resource decides a scope only when its handler or its
  object checks that scope in the membership or the share. The account scopes decide each other call:
  - The personal state of the caller for a room. This is the read markers, the star, the section, the
    notification level and the followed threads. It is also the saved messages, the reminders, the drafts
    and the list of its scheduled messages. The room checks only that the caller is a member, or checks
    nothing.
  - `chat.invoke_slash_command`, and `drive.star_items`: the stars of the caller are in its own drive.
  - A caller that removes itself: `chat.remove_member` and `drive.unshare_item` with its own id.
  - `chat.get_room` of a public room for a caller that is not a member. The handler checks the account
    scope `chat.read`, because no membership decides that read.
  - Each operation that only a person calls.

  `ACCOUNT_DECIDED` and `SELF_REMOVALS` in `resource-access.ts` name them. A test of
  [`contracts`](../../../../packages/contracts/README.md) has the exact list of the operations that a
  resource can decide. So a new operation with a `room_id` or a `space_id` is not in the list without a
  decision.
- **Account scopes.** `principals.agent_scopes` applies to the own mailbox, the own drive, and each action
  without a mailbox, room or drive. Examples are the directory, a new room, a direct message, the personal
  views of Chat, the custom emoji, webhooks and MCP Events. `directory.create_principal`,
  `directory.create_service_account` and `oauth.approve_authorization` with `new_agent` give a new account
  each scope of its kind (`AGENT_SCOPES` or `SERVICE_SCOPES`), and take no `scopes`. Nothing writes the
  account scopes after that, except a migration that adds one scope. Migration `0053` adds `webhooks.read`.
  An account from before migration `0033` keeps its narrower list.
  `authenticate` reads them on each call, and the ceiling of the kind applies again.
- **Direct checks.** A handler that checks a scope itself uses `holdsForResource`: an agent in a shared
  resource passes, because the object of the resource checks the membership. This applies to the room socket and the typing of a room socket. It also applies to the folder of a room
  in the own drive, and to the `mail.read` of a reply from a team mailbox or from the mailbox of a person. The events socket `/ws/events` keeps the account rule. It also carries
  the personal Chat state of the caller, which has no room: activity, sections, drafts, reminders and
  scheduled messages.
- **Lists.** For an agent from before without the read scope, `chat.list_rooms` and
  `drive.list_shared_drives` ask each room or drive of the page. So the list never shows a membership from
  before that the object did not narrow. `mail.list_mailboxes` reads D1, which migration `0033` narrowed,
  and shows the own mailbox with the account mail scopes.
- **Read.** `directory.get_member_access` (`GET /api/v1/directory/members/{principal_id}/access`) gives the
  access of each member: a person, an agent or a service account.
  - Who reads it. For an agent: its sponsor, an owner or an admin (`canManageAgent`). For a service account
    or a person: owners and admins only. An agent never reads its own access. A person who is not an owner
    or an admin gets `forbidden`, also for the own access.
  - The answer has the `kind` of the member, and the team mailboxes with the scopes of the membership. It
    has the shared drives and the rooms with the role. The memberships come from the index tables in D1
    (`team_mailbox_members`, `shared_drive_members` and `chat_members`). At most 200 rooms
    (`AGENT_ACCESS_LIMITS`), with `chat_rooms_truncated`.
  - For an agent or a service account, the answer has the account scopes, and the live API tokens in `tokens`
    (id, label and end). `tokens` does not list the OAuth connections: `oauth.list_grants` lists them. The
    answer also has the Drive items that others shared directly with the member, with the role. It has
    `delegated_mailboxes`: the mailbox of each person who lets the account use it, with the scopes of the
    grant.
  - For a person, `scopes`, `tokens` and `delegated_mailboxes` are empty: each token of a person has its own
    scopes, and `account.list_api_keys` lists them. A grant between two people is private. The answer has only what an owner or an admin can see in a different
    place: the team mailboxes, the shared drives and the public rooms. It does not show the private rooms,
    the direct messages or the items that others shared directly with the person
    (`confirmedRoomsOf` and `src/handlers.ts`).
  - The items shared directly come from the `shared_with_me` list of its own drive
    (`sharedItemsOfPrincipal` of [`drive`](../drive/README.md)), the newest share first, at most 200,
    with `drive_shared_items_truncated`. The drive of each item checks the access of the member again.
    So a removed share and an item in the trash are not in the list.
  - An index can have a membership from before migration `0033` that its object did not narrow. Only an
    account without each scope of the product can have one: `chat.read` and `chat.write`, or `drive.read`,
    `drive.comment` and `drive.write`. For such an account, each room and each shared drive of the answer confirms the
    membership (`confirmedRoomsOf` of [`chat`](../chat/README.md), `confirmedSharedDrivesOf` of
    [`drive`](../drive/README.md)). So the answer has the narrowed roles. This is one call for each room
    of the answer, at most 200, and one call for each shared drive of the agent. A person has no such
    membership, so the index rows are the answer.
  - `directory.get_agent_access` (`GET /api/v1/directory/agents/{principal_id}/access`) is the earlier name.
    It gives the same answer for an agent or a service account, and `not_found` for a person.
- **No escalation.** To create an agent or a service account, the credential must hold each scope of its
  kind (`grantableScopes`). A new token, a rotation, and the approval of a connection for an agent that exists
  have a similar check. The credential must hold each account scope of the agent. A membership needs no
  such check. Each person who can change the members of a resource gives an agent access to it, as for a
  person.
- **Next call.** A membership is read on each call: `teamMailboxFor` reads D1, and a room or a drive reads
  its own state. So a grant and a remove apply to the next call of each credential. An MCP client can keep
  its old tool list for the `ttlMs` of `tools/list` (5 minutes).
- **Live connections.** A remove from a room closes the room sockets of the member in the same step. A
  `subscriptions/listen` stream of MCP that watches a shared resource checks its access before each
  notification ([`mcp`](../mcp/README.md)). A webhook checks the membership before each POST
  ([`webhooks`](../webhooks/README.md#delivery)).
- **Old columns.** The Worker does not read or write `principals.access_version`. The column stays for
  the Worker from before during a deploy, and a later migration removes it (jaredwray/soldock#211). A
  credential reference from an older Worker can have the field `av`, and `checkCredentials` ignores it.
  The Worker from before compares a new reference with the column. For an agent whose `access_version` is
  1 or more, it closes a socket with `4001` (`reconnect`) during a deploy or after a rollback. After a
  rollback, it also removes a push device that an API token or an OAuth token of that agent registered.
- **Stored values.** Stored scopes that are not a list give an agent without a scope. A value outside the
  ceiling of its kind is left out. A value on the row of a person is ignored.
- **Scheduled messages.** A scheduled chat message is a lasting effect of a credential. When it is due,
  the room checks the membership of the sender: a member without `chat.write` gets `forbidden`, and the
  message fails.
- **Webhooks.** Before each POST, the delivery check (`checkDelivery` of
  [`webhooks`](../webhooks/README.md#delivery)) reads the agent that created it again. The agent must hold
  the webhook scope of the product on its account. An agent from before migration `0033` possibly lost it
  before the deploy, and its subscription then stops with `access_lost`. The check of the target is the
  check of a membership.
- **Migration `0033`.** Before it, a call of an agent in a shared resource needed the scope on its account
  and in its membership. So each membership keeps only what both allowed, and no agent gets more:
  - D1: `0033_resource_access.sql` gives each membership of an agent in a team mailbox the mail scopes
    that the membership and the account both hold. A list that is not valid JSON, or is not a JSON array,
    gives nothing.
  - Each room narrows its agent members before its first call after the deploy (`narrowAgentMembers` of
    [`chat`](../chat/README.md)). Each drive narrows its agent members and its agent grants
    (`narrowAgentAccess` of [`drive`](../drive/README.md)). A new object marks itself as done at its
    first migration.
  - [Self-hosting](../../../../docs/self-hosting.md#resource-access-for-agents) has the steps for an
    operator.
- **Agents from before migration `0027`.** The migration adds `principals.agent_scopes` and
  `agent_resources`, and copies `service_scopes` and `service_resources` of each service account into
  them. Each agent that is not a service account got each scope of its live API tokens and its live OAuth
  connections. It also got each scope of its approved OAuth codes that a client did not use.
  [Self-hosting](../../../../docs/self-hosting.md#upgrade-to-permissions-on-the-agent) has the steps.
- **Columns that are not read.** The Worker does not read `api_keys.scopes` of an agent or a service
  account, `oauth_grants.scopes` or `oauth_requests.granted_scopes`. A new row stores an empty list
  there. `oauth_requests.scopes` holds the scopes that the client asked for: the Worker shows them and does
  not use them. `api_keys.resources` is not read since migration `0026`.
- **Migration `0034`.** `0034_remove_unused_access_columns.sql` removes three columns of `principals`.
  `agent_resources` held the resource limits of an agent. `service_scopes` and `service_resources` held the
  scopes and the limits of a service account before migration `0027`. The Worker does not read or write
  them. The deploy applies the migration while the old Worker runs, so the old Worker must be from after
  the change "Access follows membership" (jaredwray/soldock#193).
  [Self-hosting](../../../../docs/self-hosting.md#remove-the-old-access-columns) has the steps.
- **Service accounts from before migration `0026`.** The migration gave an account each scope of its live
  tokens. [Self-hosting](../../../../docs/self-hosting.md#upgrade-to-permissions-on-the-service-account)
  has the steps for an operator.
- **Log.** The audit target of `directory.create_principal` and of `directory.create_service_account` is
  the id of the new principal. A membership change for a service account adds an entry to its activity log
  (`recordServiceMemberships`).
- **Rollback.** A rollback to a Worker from before migration `0033` makes the account scopes limit each
  membership again. The narrowed memberships stay narrow. After migration `0034`, a rollback to a Worker
  from before the change "Access follows membership" is not supported: that Worker reads `agent_resources`.
  A rollback to a Worker from before migration `0027` is not supported. A fresh start of the directory
  replays each bundled migration (`setup.ts`).

## Where an agent can act

An agent or a service account reaches its own mailbox, its own drive and its own calendar. It also reaches each team
mailbox, shared drive and chat room that it is a member of, as a person does. It reaches each Drive item
that a person shares with it. No list on the account names its resources.

- **Two parts.** The membership says where the agent can act. The role or the member scopes of the
  membership say what it can do there. The account scopes apply only outside these resources
  ([Access of an agent](#access-of-an-agent)).
- **Each member gives the access.** Each person who can change the members of a resource can make an agent
  a member. For a team mailbox, this is an owner or an admin. For a room, this is a member with
  `chat.add_members`. For a shared drive, this is a manager. The agent uses the resource at once, with each
  token and each connection.
- **A grant on a Drive item decides for the item.** `drive.share_item` and `drive.approve_share_request` give
  the role on the item only. They change no scope of the account. The grant decides what the account can do
  with the item, as for a person ([`drive`](../drive/README.md#a-grant-for-a-single-item)). Each person who
  can share the item can give an agent this access: its owner, or a manager of its shared drive.
- **An agent does not join a room.** `chat.join_room` accepts people only (`callers: ["human"]`). A
  person who is a member of the room adds an agent or a service account with `chat.add_members`.
- **An agent does not add an agent.** An agent or a service account cannot make a different agent or
  service account a member of a room. `chat.create_room` with such a member, `chat.add_members`,
  `chat.open_dm` and `chat.open_group_dm` get `forbidden`. So two agents cannot start a direct message
  with each other.
- **An agent asks.** The agent calls `chat.request_member`, and a person who manages the account of the
  request decides ([`chat`](../chat/README.md#a-request-of-an-agent-to-add-an-agent)).
- **`chat.add_members` comes from a person.** An agent that owns a room cannot give this member scope to
  a different agent or service account with `chat.set_member_scopes`. An owner that is a person can.
- **The requests are in the directory.** The table `chat_member_requests` has one row for each request
  that waits for a person (migration `0030`). It belongs to the [`chat`](../chat/README.md#data-inventory)
  module. The migration only adds the table, and the Worker from before does not read it. A fresh start
  of the directory drops the table and replays `0030` (`setup.ts`).
- **Rollback after `0030`.** A Worker from before this change finds no message for an item of the kind
  `member_request`, so its `chat.list_activity` removes the item as old. The table of the migration stays
  and that Worker does not use it
  ([Self-hosting](../../../../docs/self-hosting.md#an-agent-asks-before-it-adds-an-agent)).
- **An agent does not share with an agent.** An agent or a service account cannot give a grant on a Drive
  item to a different agent or service account. `drive.share_item` gets `forbidden`. It shares with a
  person as before.
- **An agent asks before it shares.** The agent calls `drive.request_share`, and a person who manages the
  account of the request decides (`deciderOf`, as for a room). An approval gives the account the role of
  the request on the item only. The account gets no scope
  ([`drive`](../drive/README.md#a-request-of-an-agent-to-share-an-item)).
- **The requests to share are in the directory.** The table `drive_share_requests` has one row for each
  request that waits for a person (migration `0032`). It belongs to the
  [`drive`](../drive/README.md#data-inventory) module. The migration only adds the table, and the Worker
  from before does not read it. A fresh start of the directory drops the table and replays `0032`
  (`setup.ts`).
- **Rollback after `0032`.** A Worker from before this change does not know the activity kind
  `share_request`. Its `chat.list_activity` looks for the item in the room with the empty id. No such room
  exists, so it removes the item as old. The table of the migration and the column `item_json` stay, and
  that Worker does not use them
  ([Self-hosting](../../../../docs/self-hosting.md#an-agent-asks-before-it-shares-an-item-with-an-agent)).
- **A person gives the access to the own mailbox.** A person makes an agent or a service account a
  delegate of the own mailbox with `mail.set_delegate`. The grant alone decides what the account can do
  there. No owner, admin or sponsor can give this access for a different person
  ([Mailbox delegates](#mailbox-delegates)).
- **A remove ends the access.** After a remove from a room, a shared drive or a team mailbox, the next call
  of the agent fails. The same applies after a person removes a delegate. Nothing on the account changes.
- **Actions without a resource.** The account scopes decide `chat.create_room`, `chat.open_dm` and
  `chat.open_group_dm`. They decide the chat operations across rooms: threads, activity, sections, saved
  messages, reminders and notification settings. They decide the personal state of the caller for one
  room, the chat webhooks and the public view of the rooms
  ([Access of an agent](#access-of-an-agent)). The caller
  kind still applies: a service account calls only an operation that names `"service"` in its callers.
- **MCP.** `canCall` lists a tool for an agent when its account holds the scopes, or when a membership can
  give them (`canTargetSharedResource`). The call itself checks the scopes with its input. A resource URI
  resolves only when the read with its input passes the same check (`canCallWith`). `resources/list` leaves
  out a kind whose list does not pass that check.
  - An agent or a service account can also call an operation with `itemGrant` without its scopes, in a call
    that no membership or share decides. The handler then gets `grantOnly`, and the drive counts only the
    grants on single items ([`drive`](../drive/README.md#a-grant-for-a-single-item)). `canCall` lists such a
    tool. A grant on an item does not make a resource kind visible.

## Team mailboxes

A team mailbox is a shared mailbox with its own address, for example `support@example.com`. It is
not a principal: it has no credential, no scopes and no role, and nobody signs in as it. It is a
resource with a list of members. Each member, a person or an agent, uses it with their own
credential. The [`mail`](../mail/README.md#mailboxes) module holds its mail.

**Member scopes.** A membership says what the member can do in the mailbox, with the mail scopes
`mail.read`, `mail.modify` and `mail.send` (`MAILBOX_MEMBER_SCOPES`). The rule is the same for a person,
an agent and a service account. A room has scopes for each member too
([`chat`](../chat/README.md#member-scopes)), and a shared drive has a role for each member
([`drive`](../drive/README.md#shared-drives)).

- A new member gets the three scopes. `directory.add_team_mailbox_member` takes `scopes` for fewer. The
  first members of `directory.create_team_mailbox` get the three.
- For a member, `scopes` replaces the scopes of the membership. Without `scopes`, a second call changes
  nothing: it does not give the three again. A membership has at least one scope. A remove takes the
  access away.
- A call of a person in the mailbox needs its scope in the credential and in the membership. A call of an
  agent needs it in the membership only ([Access of an agent](#access-of-an-agent)). A member with only
  `mail.send` sends from the address and reads nothing. A reply reads the message that it answers, so
  `mail.send` with `reply_to_message_id` also needs `mail.read` in the membership. A lost scope ends at the next call, because
  `teamMailboxFor` reads D1 on each call.
- `team_mailbox_members.scopes` stores them as a JSON list (migration `0029`). A member from before the
  migration has the three: each member could read the mailbox, change it and send from it. A stored value
  that is not a list of mail scopes gives no scope.
- `members` of a team mailbox has each member with its scopes. `member_ids` stays, in the same order.
  `mail.list_mailboxes` and `directory.get_member_access` show the scopes of the membership.
- **An agent or a service account uses the membership at once.** The membership alone decides what it can
  do in the mailbox. Nothing changes on the agent, and the result of the call has no change of an agent.
  A remove ends the access at the next call.

**The access of the organization.** `directory.set_team_mailbox_access` opens a team mailbox to everyone in the
organization, as `drive.set_shared_drive_access` opens a shared drive. `everyone_scopes` has what each person can do
without a membership. An empty list, the default, is for the members only.

- A member has the scopes of its membership and the scopes of everyone. `accessibleMailbox` makes this set, and each
  check of a team mailbox uses it: `teamMailboxFor`, `teamMailboxesOf` and `teamMailboxScopes`. So the change applies
  at the next call. It includes the people who join the organization later.
- `open_to_agents` and `open_to_service_accounts` open the mailbox to those accounts too. The two are false when a
  call does not set them, and a mailbox for its members only gets `invalid` with them.
- **An agent never sends with this access.** The approval rule of a sender is on its membership. So an agent or a
  service account gets `mail.read` and `mail.modify` at most, and it sends only as a member (`openScopes`).
- **The account scopes count here.** A membership decides for one account without its account scopes. An access for
  each agent has no such decision, so the account needs each scope too. Chat and Drive have the same rule.
- The approval rule of a member applies also when `mail.send` comes from this access. A person who is not a member
  has no rule and sends at once. Such a person does not decide the drafts of the members, and does not read their
  approved recipients.
- `directory.get_member_access` shows the memberships only, as for a shared drive.

- Only owners and admins create a team mailbox, rename it, and change its members and its access
  (`directory.create_team_mailbox`, `directory.update_team_mailbox`, `directory.set_team_mailbox_access`,
  `directory.add_team_mailbox_member`, `directory.remove_team_mailbox_member`). These operations
  need `directory.write` and accept humans only. So an agent can never add itself, and a member
  cannot add others.
- An owner or an admin gets access to the mail only as a member, or as each person through the access of the
  organization. The creator is not a member
  unless `member_ids` names them.
- Each principal with `directory.read` sees each team mailbox and its members
  (`directory.list_team_mailboxes`), as it sees each principal.
- Principals, team mailboxes and [mailbox aliases](#mailbox-aliases) share one set of addresses.
  Triggers in D1 keep an address in one of `addresses`, `team_mailboxes` and `team_mailbox_aliases`
  only, in the transaction of the write. A team address is lowercase, uses a saved mail domain, and
  cannot contain `+`. A domain with a team mailbox address cannot be removed.
- A rename changes only `display_name`. The mail handlers read the name from D1 on each call, so
  the members see the new name at once, and the next send has it in `From`.
- The address of a team mailbox cannot change. Stored mail names the old address in `To` and `Cc`,
  so Reply all would send to an address that the mailbox no longer owns, and a new holder of the
  old address would get those replies. A later change of address can keep the old address as an
  alias. To receive mail at a different address now, add an alias.
- A team mailbox can have 100 members (`TEAM_MAILBOX_LIMITS.members`). A second add of the same
  member without `scopes`, and a remove of a principal that is not a member, change nothing.
- `resolveMailboxAddress` gives the mailbox of an address (the own mailbox of a principal, or a
  team mailbox, for a primary address or an alias) for inbound and local delivery. `teamMailboxFor` is the access check of each
  mail operation, with the scopes that the operation needs in the mailbox. It reads D1 on each
  call, so removed access ends at once.
- No operation changes the address of a team mailbox or removes it yet.

## Mailbox aliases

An alias is an extra address that receives mail for a mailbox. The own mailbox of a person, an agent or
a service account can have aliases, and a team mailbox can have aliases. Mail to an alias goes to the same
mailbox as mail to the primary address. Mail from the mailbox uses the primary address by default. A
sender can send from an alias with `from_address` of `mail.send` (see [Send from an alias](../mail/README.md#send-from-an-alias)).

- **Storage.** The alias of the own mailbox of a principal is a row of `addresses` with
  `is_primary = 0`. The alias of a team mailbox is a row of `team_mailbox_aliases` (migration `0040`).
  Each read of a principal joins `is_primary = 1`, so an alias never shows as the address of a principal.
- **One set of addresses.** The unique key of `addresses`, the unique key of each team table and the
  triggers of migrations `0005` and `0040` keep an address in one place only, in the transaction of the
  write. So an alias cannot have the address of a principal, a team mailbox or a different alias, and a
  new principal or team mailbox cannot have the address of an alias.
- **Who changes them.** Only owners and admins add and remove an alias (`directory.add_mailbox_alias`,
  `directory.remove_mailbox_alias`). These operations need `directory.write` and accept humans only. An
  address belongs to the organization, so a member or an agent cannot take an address such as `ceo@`
  for its own mailbox. An admin can change the aliases of each team mailbox and of each own mailbox,
  also of the own mailbox of that admin. Only the owner is out of reach: only the owner changes the
  aliases of the own mailbox of the owner, and an admin gets `forbidden` there.
- **Sign-in.** An alias is not a sign-in name. `resolvePrimaryAddress` in `store.ts` reads only primary
  addresses, so a sign-in with an alias gets the same refusal as an unknown address. A wrong password for
  an alias does not count against its holder, so it cannot lock the holder.
- **Who reads them.** `directory.list_mailbox_aliases` needs `directory.read`. An owner or an admin reads
  the aliases of each mailbox. A principal, also an agent or a service account, reads the aliases of its
  own mailbox. A principal that can use a team mailbox reads the aliases of that mailbox. Each other caller gets
  `forbidden`, also for a mailbox that does not exist.
- **Checks.** The address is lowercase. Its local part can contain only letters, digits, dots, hyphens
  and underscores (`AliasAddress` in the contracts), so it is safe in the path of the remove. It uses a
  saved mail domain. It cannot contain `+`, because mail to `alias+tag@` reaches `alias@`. A mailbox can
  have at most 10 aliases (`MAILBOX_ALIAS_LIMITS.aliases`). The insert counts in its statement, so two
  parallel calls cannot go past the limit. The `setup_lock` row blocks a new alias during a reset.
- **Idempotent.** An add of an alias that the mailbox has changes nothing. Two parallel calls that add
  the same alias to the same mailbox give the same result: the call that loses the insert reads the holder
  of the address again. The primary address of the
  mailbox, and an address of a different mailbox, give `conflict`. A remove of an alias that the mailbox
  does not have changes nothing. A remove of the primary address gives `invalid`.
- **Delivery.** `resolveMailboxAddress` reads aliases, so inbound mail and local mail to an alias go to
  the mailbox, also with a `+tag`. A local message to the primary address and to an alias of the same
  mailbox arrives one time. After a remove, inbound mail to the alias gets `5.1.1`, and a different mailbox can
  have the address. The mail that the alias received stays.
- **Lifecycle.** A domain with an alias cannot be removed. The deletion of a principal deletes its
  addresses, so its aliases are free. No operation removes a team mailbox yet. A directory reset drops
  `team_mailbox_aliases` with the other team mailbox tables.
- **Audit.** Each add and each remove that changes something writes an audit line with the target
  `<mailbox id>:<address>`. A change of an alias of a service account also goes in its activity log.
- **Outputs.** `mail.list_mailboxes` lists the aliases of each mailbox that the caller can send from
  (`aliasesOfMailboxes`). A mailbox without `mail.send` lists none.
- **Not built yet.** A change of the primary address, and the aliases in the outputs of
  `directory.list_principals` and `directory.list_team_mailboxes`. Reply all from the API keeps an alias
  as a recipient. The alias goes to the same mailbox, so the mailbox gets no second copy. The web app
  leaves out the aliases of the open mailbox.

## Mailbox delegates

A person can let other people and agents use the own mailbox. Each of them is a delegate of that mailbox.
The [`mail`](../mail/README.md#delegated-mailboxes) module has the operations and the rules of the mail.
This module owns the grants and the check of each call (`mailbox-delegates.ts`).

- The D1 table `mailbox_delegates` has one row for each grant (migration `0037`): `mailbox_id` is the id
  of the person who owns the mailbox, `principal_id` is the delegate, and `scopes` is a JSON list of
  `mail.read`, `mail.modify` and `mail.send`, as for a member of a team mailbox. A stored value that is not
  a list of mail scopes gives no scope.
- The table is empty at the start. So nobody but its owner uses the mailbox of a person until that person
  adds a delegate.
- Only the owner of the mailbox writes its rows (`mail.set_delegate`, `mail.remove_delegate`). The
  operations accept people only and need `mail.share`. An agent holds no `mail.share`, so it cannot give
  access to its own mailbox. The role of an owner or an admin of the organization gives no right here.
- Only the person gets a token of the person with `mail.share` or `calendar.share` (`OWN_KEY_SCOPES`).
  `calendar.share` gives the grants of the own calendar of the person (see the
  [calendar module](../calendar/README.md#grants)). `account.create_api_key`
  and `account.rotate_api_key` refuse an owner or an admin who acts for a different person, when the token
  holds that scope (`requireOwnShareKey`). A grant stays after a token ends, so a token that an admin made must
  not make one. An owner or an admin can still set a new password for a person and sign in as that person:
  the person sees that, because the old password stops.
- An archived principal can be a delegate. The grant has an effect only after a restore.
- A delegate is a person, an agent or a service account. A principal is never a delegate of the own
  mailbox: a CHECK in D1 refuses the row.
- A mailbox can have 25 delegates (`MAILBOX_DELEGATE_LIMITS.delegates`). The count is in the SQL of the
  insert, so two parallel calls cannot go past the limit. A change of the scopes of a delegate takes no
  new place.
- `delegatedMailboxFor` is the check of each mail operation in the mailbox of a different person, and
  `delegatedMailboxesOf` gives the list for `mail.list_mailboxes`. Both read D1 on each call, so a removed
  grant and a removed scope end at once.
- A grant counts only while the owner is a person who is not archived and not deleted. The two queries
  check this, so an archive of the owner stops the access, and a restore gives it back.
- `directory.delete_principal` removes each row that names the principal, as the delegate or as the owner.
- For an agent or a service account, the grant alone decides what it can do in the mailbox
  ([Access of an agent](#access-of-an-agent)). `resourceDecidedScopes` treats the id of a different
  principal in `mailbox_id` as a resource that decides. The handler then refuses a caller without a grant.
- `directory.get_member_access` shows the delegated mailboxes of an agent or a service account, so its
  sponsor, an owner or an admin sees where it can act. It does not show the grants between two people.
- A change for a service account writes an entry in its activity log (`recordServiceMemberships`).
- The migration only adds the table. A Worker from before it does not read the table, so a rollback
  leaves the rows unused: each mailbox of a person is private again until the new Worker runs.
- A fresh start of the directory drops the table and replays `0037` (`setup.ts`).

## The approval rule of a mailbox

The approval rule makes the mail of one sender from one mailbox wait for the approval of a person. The
[`mail`](../mail/README.md#the-approval-rule-of-a-mailbox) module applies the rule in `mail.send` and
has the rules of the mail. This module owns the stored rule and the operations that change it
(`mail-approval.ts`, migration `0058`).

| Sender and mailbox | Row | Columns | Default |
| --- | --- | --- | --- |
| An agent or a service account, in its own mailbox | `principals` | `mail_approval`, `approved_recipients`, `auto_cc` | On |
| A delegate, in the mailbox of a person | `mailbox_delegates` | `approval`, `approved_recipients` | Off |
| A member, in a team mailbox | `team_mailbox_members` | `approval`, `approved_recipients` | Off |

- `approved_recipients` is a JSON list of addresses in lowercase, at most 200
  (`MAIL_APPROVAL_LIMITS.approvedRecipients`). `auto_cc` is a JSON list of principal ids, at most 10: the
  [copy list](../mail/README.md#the-copy-list-of-an-agent) of the agent.
- The columns of `principals` have no effect on the row of a person. A person has no rule in the own
  mailbox, and `mail_approval` of a person is null in the output of each directory operation.
- `directory.update_agent_mail_approval` changes the rule, the approved recipients and the copy list of
  an agent or a service account. It is for people only, with `directory.write`. The people who change the
  outbound policy can call it: the sponsor of an agent, an owner or an admin, and only an owner or an
  admin for a service account (`agentToManage`). An agent never changes its own rule.
- Each id in `auto_cc` must be a person who is not archived and not deleted. The SQL of the update checks
  this, so a person who leaves during the call is not stored. If not, the call gets `invalid`.
- A person in the copy list who is archived or deleted later stays in the stored list, and gets no copy.
- `mail.set_delegate` takes `requires_approval` and `approved_recipients` for the rule of a delegate. Only
  the owner of the mailbox calls it.
- `directory.add_team_mailbox_member` takes the same two fields for the rule of a member. Only an owner or
  an admin calls it. A call without a field keeps its value.
- The action `approve_always` of `mail.approve_draft` adds addresses to `approved_recipients`
  (`addApprovedRecipients`). The write applies only to the list that it read, so two calls at the same
  time lose no address.
- The approved recipients and the copy list are addresses of people. So the directory gives them to few
  callers. `directory.list_principals` and `directory.get_principals` give `mail_approval` only to the
  agent and to the people who manage it, and null to each other caller. `directory.list_team_mailboxes`
  gives `approved_recipients` of a member only to an owner, an admin, a person who is a member of that
  mailbox, and the member of the row. Each other caller gets an empty list.
- The audit line of a change has the state of the rule and the sizes of the lists. It never holds an
  address. A change for a service account also writes an entry in its activity log.
- The deploy applies the migration while the Worker from before runs. That Worker names no new column, so
  each new row gets the defaults. Each agent and each service account that exists gets the rule: its mail
  from its own mailbox waits after the new Worker runs.
- A Worker from before the migration does not read the columns. So after a rollback, no rule applies, and
  the drafts that wait stay until they expire.
- A fresh start of the directory replays `0058` (`setup.ts`). The backup copies the three tables
  ([archive](../archive/README.md)).

## The setting of suggestions

An agent or a service account accepts a [suggestion in a doc](../collab/README.md#suggestions) only when a person permits it. The code is in
`suggestions.ts`.

| Value | Where | Who changes it |
| --- | --- | --- |
| The default of the organization, off at first | `comment_settings.agents_accept` | An owner or an admin, with `comments.update_settings` |
| The value of one agent: on, off, or NULL for the default | `principals.accept_suggestions` | The people who change its outbound policy (`agentToManage`), with `directory.update_agent_suggestions` |

- The two operations are for people only. An agent never changes its own setting. `comments.update_settings` needs a
  credential with every human scope (`assertFullCredential`). Each change writes an audit line.
- `assertAcceptsSuggestions` reads the two values with one query for each accept. A missing row is off. When the read fails, the
  accept gets `unavailable`.
- The output of a principal has `suggestion_accept`: `setting` (`default`, `on` or `off`) and `allowed`, the result. It is null
  for a person, and in the directory for a caller who is not the agent and does not manage it.
- The column has no effect on the row of a person.
- The setting gives no access. `docs.edit` does not read it: an agent with the editor role can change the text with that operation.
- The backup of the directory copies the row and the column. A fresh start of the directory drops the table and replays
  `0071`, so the default is off again.

## Mail domain settings

Owners and admins manage email domains on the Admin page. The `mail_domains` table in D1 stores each domain.
`directory.list_mail_domains`, `directory.add_mail_domain`, and `directory.remove_mail_domain` expose the same settings through REST and MCP.
The read operation needs `directory.read`. Changes need `directory.write`. Members and agents cannot use these operations.

Domains use lowercase DNS names, without a URL scheme, path, wildcard, or mailbox name. Duplicate additions have no effect.
A domain with mailbox addresses cannot be removed.
Database triggers enforce this rule during concurrent account and domain changes.

Migration `0003_mail_domains.sql` copies the domains of existing mailbox addresses into settings.
Add unused domains from the old deployment configuration on the Admin page after the upgrade.
A saved domain does not verify DNS or configure Cloudflare Email Routing or Email Service.

### Address check

`directory.check_address` (`GET /api/v1/directory/address-availability?address=…`) tells if a new
principal can get an address. The New member form of the web app calls it while the admin types.

- Only owners and admins can call it, with `directory.read`. Members and agents get `forbidden`. An agent
  does not see the tool.
- The output has the address in lowercase, `available`, `reason` and `message`. `reason` and `message`
  are null when the address is available.
- The checks run in this sequence. The first check that fails gives the reason:
  1. `plus_tag`: the local part has a `+`. Mail to `user+tag@` goes to `user@`.
  2. `domain_not_saved`: the domain is not in `mail_domains`.
  3. `taken`: the address is in `addresses`, `team_mailboxes` or `team_mailbox_aliases`
     (`resolveMailboxAddress`), so also an alias is taken. An archived principal keeps its addresses. A
     deleted principal has none. The message names the holder ([Taken addresses](#taken-addresses)).
- The result is advice only. The insert of a create still does the unique check. If a different request
  takes the address first, the create gets `conflict`.
- A check writes no audit line, and it changes nothing. For a taken address, it reads the name of the holder.

### Taken addresses

Only owners and admins create principals, service accounts and team mailboxes, approve an OAuth request
for a new agent, add aliases and check addresses. With `directory.read`, they can read each mailbox and its
aliases, so a taken address gives a message that names the holder (`addressHolderText` in
`mailbox-aliases.ts`). A credential without `directory.read` gets a message that does not name the holder
(`canNameAddressHolder`). The message gives:

- The display name of the holder: a person, the agent, the service account or the shared mailbox.
- The primary address of the holder, and "archived" for an archived principal.
- "belongs to" for a primary address, and "is an alias of" for an alias.

For example: "That address is an alias of Ada Lovelace (ada@dock.test)." A create does this check before
the insert (`assertAddressFree`). The insert still does the unique check. If a parallel request takes the
address first, the create gets the message of `conflictOf`, which does not name the holder.

## Credentials

| Credential | Who | Where |
| --- | --- | --- |
| API token `sdk_<43 base64url characters>` | Humans, agents and service accounts | `Authorization: Bearer` on `/api/v1` and `/mcp`. It can have an end ([API tokens with an end](#api-tokens-with-an-end)), and a new secret ([Rotation of a token](#rotation-of-a-token)). Only the SHA-256 is stored |
| Password (12 to 128 characters) | Humans only | `POST /auth/session`. Only a PBKDF2-HMAC-SHA256 hash is stored: 100,000 iterations (the most that workerd allows), a 16-byte random salt, NFKC normalization. The stored form names the scheme and the iterations, so a later version can raise the work |
| TOTP code (6 digits, 30 seconds, HMAC-SHA1, RFC 6238) | Humans who turned it on | `POST /auth/session`, with the password. A code from one step before or after the current step also works. Each code works one time (`totp_last_step`) |
| Passkey (WebAuthn, ES256 or RS256) | Humans who added one | `POST /auth/passkey`, in place of the password and the TOTP code, or `POST /auth/session`, after the password in place of the code. Only the public key is stored. [Passkeys](#passkeys) has the rules |
| OAuth access token `sdo_<43 base64url characters>` | Agents, through an MCP client | `Authorization: Bearer` on `/api/v1` and `/mcp`. It works for one hour. Only the SHA-256 is stored |
| OAuth refresh token `sdr_<43 base64url characters>` | MCP clients | `POST /oauth/token`. It works for 30 days, and each refresh gives a new one. Only the SHA-256 is stored |
| Authorization code `sdc_<43 base64url characters>` | MCP clients | `POST /oauth/token`, with the PKCE verifier. It works one time, for 60 seconds. Only the SHA-256 is stored |
| Invite link `<origin>/invite#sdi_<43 base64url characters>` | Humans without a password | `POST /auth/invite/check` and `POST /auth/invite/accept`, from the web app. It works one time, for 7 days (`INVITE_DAYS`). Only the SHA-256 is stored. [Invite links](#invite-links) has the rules |
| Session cookie `__Host-soldock_session` | Humans only | The web app. `Secure`, `HttpOnly`, `SameSite=Lax`. It ends after 30 days without use, or at the limit that an admin sets ([Session lifetime](#session-lifetime)). It holds every human scope. Only the SHA-256 is stored |
| `SETUP_TOKEN` Worker secret | The operator | `/auth/setup` and the rebuild routes `/auth/setup/rebuild/*` of [`archive`](../archive/README.md#how-a-rebuild-works) only: `POST` checks it, and `GET` reports its state, never its value. At least 32 characters (`SETUP_TOKEN_MIN_LENGTH`), or setup stays off. Delete it after setup or a rebuild |

`/auth/*` routes (not operations, because they create credentials):

- `GET /auth/setup`: public. A valid `SETUP_TOKEN` returns `setup_needed: true`,
  `start_fresh_available: true`, and the token state without a D1 query.
  Without a valid token, an empty directory gets the token state.
  A directory with accounts gets only `setup_needed: false` in that case.
- `POST /auth/setup`: creates the owner, once, when the directory is empty. It creates no API token. A
  guarded insert in one D1 transaction stops two concurrent setups. The request includes `mail_domain`.
  Setup saves that domain and the owner in the same transaction. The owner address must use that domain.
  The owner address cannot contain `+`. The body also holds the owner's password (`Password`, 12 to
  128 characters). Setup takes no TOTP secret: after setup, the web app offers two-step verification
  through `account.create_totp_secret` and `account.enable_totp`, and the owner can skip it. When
  the request has an `Origin` header of this origin (the web app), setup also
  signs the owner in with a session. A request from a different origin gets `403`. A request
  without an `Origin` header (`curl`) gets the owner and no session. If the session cannot be made
  after the owner exists, the response is still `201`, without a session, because setup cannot run
  again. The owner then signs in with the password, and creates tokens with `account.create_api_key`.
- `POST /auth/setup/verify`: checks the setup token and origin before the web app offers setup choices.
  It creates no session. The final setup request checks the token again.
  After a correct token, it returns `SetupVerifyResult`: `empty`, `has_accounts`, or `unknown`.
  The value `unknown` means that the directory query failed, for example with an old schema.
  A failed query does not fail the request, so a fresh start stays available.
- The schemas of these routes are in `@asterra/contracts` (`SetupStatus`, `SetupVerifyResult`,
  `SetupInput`, `SetupResult`).
- `POST /auth/setup` with `start_fresh: "DELETE DIRECTORY"` deletes all directory accounts,
  addresses, tokens, sessions, passwords, and OAuth clients and connections. It recreates the schema from the bundled migrations
  (`0001`, then each later migration except `0002` and `0015`, in that order), so a fresh directory has the schema of an upgraded one.
  It records these migrations and `0002` in `d1_migrations`, the table that `wrangler d1 migrations apply`
  reads. Otherwise a later migration run applies `0004` again, and its copy of the principals drops
  the passwords.
  The reset, new domain, and new owner share one D1 transaction. A failure rolls back all three.
  Saved mail domains stay in place. The reset restores the domain constraints after it recreates the account tables.
  The same token and origin checks apply. This path works with the old schema without `sign_in_email`.
  R2, queues, and mailbox Durable Objects stay in place. New accounts have new IDs and cannot access old mail.
  The reset also drops the AI settings and the AI usage ledger, and makes them again with AI off: the
  ledger names the old mailboxes. The classifier outbox of each old mailbox goes with its other outboxes.
  The reset also removes each team mailbox with its members and its aliases, and each grant of a mailbox delegate. It drops the two triggers
  on `mail_domains` that refer to the team mailbox tables first: a table rename in the replay of `0004` fails while a trigger refers to a missing table.
  The `setup_lock` row blocks new principals and new team mailboxes during the reset. Each old mailbox, also each
  team mailbox, persists a pause marker.
  Setup waits for active deliveries before it replaces the directory, then cancels the remaining old outboxes.
  A failed directory transaction resumes the old mailboxes and releases the lock.
  The reset lease expires after ten minutes. A later reset can replace an abandoned lease.
  The directory transaction checks lease ownership, so an older request cannot replace the newer result.
  Delete `SETUP_TOKEN` after setup to disable this option.
- The schemas of the sign-in route are in `@asterra/contracts` (`SignInInput`, `SignInResult`,
  `Password`, `TotpCode`, `SIGN_IN_MAX_FAILURES`, `SIGN_IN_LOCK_MINUTES`).
- `POST /auth/session` (`{ address, password, totp_code?, passkey? }`): sign-in. The address is an Asterra
  address of the human, in any case.
  - A correct password, for a person without two-step verification, gives `200 { "status": "signed_in" }`
    and the session cookie.
  - A correct password, for a person with two-step verification, and no second step gives
    `200 { "status": "totp_required" }` and no cookie. The web app then asks for the code and sends
    the same body again with `totp_code`. Spaces and hyphens in the code are ignored.
    For a person with a passkey, the answer also has `passkey`, and the body can have `passkey` in place of
    `totp_code` ([the second step](#a-passkey-as-the-second-step)).
  - An unknown address, an agent, a person without a password, a wrong password, a wrong or used
    code, a passkey that does not pass, and a lock all get the same `401`. Each of them runs one password derivation, so the time
    is about the same.
  - Each attempt adds one to `sign_in_failures` before the compare, in one statement, so parallel
    guesses cannot go past the limit. The 10th attempt (`SIGN_IN_MAX_FAILURES`) locks sign-in for 15
    minutes (`SIGN_IN_LOCK_MINUTES`) and starts the count again. A success, and
    `account.set_password`, clear the count and the lock. The step with the password only counts as an attempt.
  - The success write and the new session share one D1 transaction. The write matches only while the
    password hash and the TOTP secret are the ones that the attempt checked, and, with a code, while
    its step is after the last used step. The session insert runs only when that write matched. So a
    password change, or two-step verification that turns on, during the check makes the sign-in fail,
    and two requests with one code give one session.
  - A success writes an `auth.sign_in` audit line with the credential `password`,
    `password_totp` or `password_passkey`.
    Each sign-in deletes the sessions of that human that ended: by the idle limit or by the absolute limit.
  - Known limit: a guess for a known address writes to D1 and an unknown address does not, so the
    time of the `401` can tell if an address has an account.
  - Known limit: attempts are keyed by the person only. Somebody who knows the address can keep the
    account locked, so the person cannot sign in to the web app until it stops. Existing sessions
    and API tokens still work.
- A session holds every human scope, because sign-in proves the password and, when it is on, the
  TOTP code. When you revoke an API token, the sessions stay. To end the sessions of a person, set a
  new password (`account.set_password`).
- The sign-in route needs an `Origin` header of this origin, or it gets `403`.
- The bodies of `/auth/*` requests can be at most 4 KiB. A larger body gets `413` while it streams.
- `POST /auth/invite/check` (`{ token }`) and `POST /auth/invite/accept` (`{ token, password }`): the
  page of an invite link. [Invite links](#invite-links) has the rules.
- `POST /auth/passkey/options` and `POST /auth/passkey`: the sign-in with a passkey. [Passkeys](#passkeys) has the
  rules.
- `POST /auth/sign-out`: deletes the session.

## Session lifetime

A browser session has two limits. The code is in [`sessions.ts`](sessions.ts).

- **The idle limit: 30 days** (`SESSION_LIMITS.idleDays`). `sessions.expires_at` is the end. Each use of the
  session moves the end to 30 days from that use. A session that nobody uses for 30 days ends.
- **The absolute limit: off, or 1 to 365 days.** An owner or an admin sets it for the organization. With a
  limit, a session ends that number of days after the sign-in (`sessions.created_at`), also when the person
  uses it each day. Without a limit, a session that somebody uses does not end.

What a use is:

- A use is an HTTP request from this origin that `authenticate` accepts with the session cookie, on each path
  of the Worker: REST, the uploads and downloads, the call routes of Meet, and the upgrade request of a socket.
- The request must come from this origin (`fromThisOrigin`). SameSite=Lax sends the cookie with a link or an
  image of a different site, and that request must not keep a session alive. It still gets its answer.
  - With a `Sec-Fetch-Site` header, the value must be `same-origin` (the web app) or `none` (the person
    opened the address). Each current browser sends this header.
  - Without that header, the `Origin` header must be this origin. A browser sends `Origin` with each change
    and with each socket upgrade, so an old browser renews with those requests.
  - A client that is not a browser and sends none of the two headers does not renew. Its session ends 30
    days after the sign-in. Such a client must send `Origin`, or use an API token.
- These are not a use: a message on a socket that is already open, a credential check (`checkCredentials`),
  and the delivery of a notification (Web Push, the `socket` transport, a queue consumer). `/mcp` takes no
  session.
- A socket lives one hour at most (`EVENTS_SOCKET_MAX_MS`). The web app then opens a new one, and that
  upgrade request is a use. So a tab that stays open keeps its session until the absolute limit, also when
  nobody is at the computer. For a shared computer, the absolute limit is the control.

How the renewal works (`renewSessions`, one Hono middleware for all paths):

1. `authenticate` reads the session and records it for the request. It writes nothing.
2. After the handler, the middleware calculates the new end: 30 days from now, but not later than the absolute
   limit.
3. When the new end is more than one day later than the stored end, it writes the new end. So each session
   gets one write in a day at most. The write matches the end that `authenticate` read. Thus two requests at
   the same time write one time, and a session that a sign-out deleted stays deleted.
   - When the new end is the absolute limit, it writes also for a smaller step. If not, a session with a
     limit of 31 days ends on day 30. This is one more write for each session at most.
4. The same response then sets the cookie again, with the `Max-Age` of the new end. This also applies to the
   `101` response of a socket upgrade.
5. The write completes before the response goes. If the write fails, the response has no new cookie, and a
   later request tries again.

How the absolute limit applies:

- `sessionLive` is one SQL condition for the two limits. `authenticate`, `checkCredentials` and the cleanup at
  sign-in use it. So a lower limit applies to each of them at the next read, with no write to the sessions.
- `directory.update_session_settings` also deletes the sessions that ended, in the same transaction, two
  times. Before the write, it deletes each session that ended by the limit that applies until then: a session
  can pass that limit after the last change, and its row then stays until a sign-in of the person. After the
  write, it deletes each session that is older than the new limit. So a higher limit or no limit later does
  not bring an ended session back. The second delete includes the session of the admin who makes the change,
  when it is older than the new limit.
  The two deletes use the time of D1 at the transaction (`SQL_NOW`), not a time that the Worker read before
  it. So a session that passes the old limit between that read and the transaction does not stay.
- A socket or a push device of an ended session stops at its next credential check.
- A new session gets its end from the two limits, at a sign-in, at setup and at an invite (`newSessionEnd`).
  So with a limit of 7 days, `expires_at` and the `Max-Age` of the cookie are 7 days.
- After an admin sets a lower limit, a session that is younger than the new limit keeps its stored end, which
  can be later than the new limit. The server decides with the two limits at each read.

**The end in `account.whoami`.** `account.whoami` gives `session_ends_at`, the end of the browser session of the
call (`storedSessionEnd` in `sessions.ts`). It is the stored end `expires_at`, or the absolute limit when that is
first. It is `null` for an API token and an OAuth connection.

- It is the stored end before the renewal of the same request. The handler cannot know that renewal. Thus the
  value is a lower limit, and a later call gives a later end.
- The Asterra app sends it to the core as the end of the offline key at each sync
  ([offline mode](../../../client/README.md#phase-5-as-built)). Thus the saved data on a device does not stay
  readable longer than the session can, also with a short absolute limit.

A session still ends early as before: a sign-out, a new password, a change of two-step verification, an
archive and a delete.

The settings are operations:

- `directory.get_session_settings` (`GET /api/v1/directory/session-settings`, scope `directory.read`): each
  person reads `{ max_days }`. `null` is no limit.
- `directory.update_session_settings` (`POST` on the same path, scope `directory.write`): owners and admins
  only. The credential must hold every human scope, as for an archive (`assertFullCredential`), because a
  lower limit ends sessions of each person. `max_days` is `null` or a whole number from 1 to 365
  (`SESSION_LIMITS.maxDaysMax`). It writes an audit line with the new value (`none` or the days).
- An agent and a service account cannot call them: they have no browser session. The web app has the
  setting in **Admin › General**.
- Known limit: a response with a new cookie can arrive late. If the person signs out and signs in again in
  the same browser before it arrives, the late response replaces the cookie of the new session with the
  cookie of the old one. The old session is deleted, so the next request gets `401`, and the person signs in
  again. The state of the server stays correct.

## Offline setting

The organization decides if the Asterra app can keep a copy of Asterra on a device
([offline mode](../../../client/README.md#offline-mode)). The setting is one row in the D1 table
`offline_settings` ([`offline.ts`](offline.ts)). Migration `0061_offline_settings.sql` makes the table and the
row, with the value `off`.

- `directory.get_offline_settings` (`GET /api/v1/directory/offline-settings`, scope `directory.read`): each
  person reads `{ offline }`. A missing row reads as `"off"`.
- `directory.update_offline_settings` (`POST` on the same path, scope `directory.write`): owners and admins
  only. The credential must hold every human scope (`assertFullCredential`), because the setting lets a device
  keep a copy of the data of each person. `offline` is `"off"` or `"app"`. The last write wins. It writes an
  audit line with the target `offline` and the new value.
- An agent and a service account cannot call them. The web app has the setting in **Admin › General**.
- With `"app"`, each person can turn on offline mode for a workspace on a device, in the Asterra app only. With
  `"off"`, each device deletes its copy at its next read of the setting.
- The backup of the directory copies the row (`offline_settings: "copy"`), and a restore puts it back after
  `session_settings`. A fresh start of the directory drops the table and replays `0061`, so the setting is
  `"off"` again.

## Services

An owner or an admin turns a core service on or off for the organization: Mail, Calendar, Chat, Meet and Drive.
Docs, Sheets and the version history are part of Drive. The setting is one row in the D1 table `service_settings`
([`services.ts`](services.ts)). Migration `0065_service_settings.sql` makes the table and the row, with each
service on.

- `directory.get_service_settings` (`GET /api/v1/directory/service-settings`, scope `directory.read`): each
  person reads which services are on. A missing row reads as each service on. An agent and a service account read the
  list in `account.whoami`.
- `directory.update_service_settings` (`POST` on the same path, scope `directory.write`): owners and admins only.
  The credential must hold every human scope (`assertFullCredential`). The input has only the services to change, so
  two changes at the same time both stay. It writes an audit line. An agent and a service account cannot call it.
- `account.whoami` returns `services`, the list of the services that are on.
- `authenticate` reads the row for each request, and puts the services in the caller. No cache holds them, so a
  change applies to the next request. `invokeOperation` refuses each operation of a service that is off with
  `service_disabled` (403), for each kind of principal and for REST and MCP. A read that fails refuses the request.
- `DOMAIN_SERVICES` of [`packages/contracts`](../../../../packages/contracts/README.md) gives the service of each
  domain. The directory, the account, webhooks, notifications, AI, feedback and backups are always on. The operations of
  `ALWAYS_ON_OPERATIONS` stay available too, for example the settings of a service in Admin.
- **The data stays.** To turn a service off deletes nothing. A backup has the data of each service, and a restore works.
- The backup of the directory copies the row (`service_settings: "copy"`). A fresh start of the directory drops
  the table and replays `0065`, so each service is on again.

A surface without a caller asks `readServices` or `assertService`:

| Surface | While its service is off |
| --- | --- |
| Inbound mail ([`mail`](../mail/README.md#inbound)) | The Worker rejects the message with `5.3.2`. A message that a queue holds already is delivered |
| Mail that waits for an approval ([`mail`](../mail/README.md#expiry)) | A draft whose time comes gets one more day, so it does not expire while nobody can decide |
| The notice before a token of a service account ends | It waits for Mail. If Mail stays off, nobody gets it |
| The events socket of a principal | It opens for each product. After a change of the services, its next check closes it, and the client opens a new one |
| Events in a calendar ([`calendar`](../calendar/README.md)) | A reminder goes to nobody, and it does not come later. While Mail is off, an event gets no new attendee by mail. The attendees that it has still get the changes by mail |
| Chat ([`chat`](../chat/README.md)) | A socket of a room does not open. An incoming webhook, a custom emoji and the messages of a meeting guest are refused. Scheduled messages and reminders wait, and go out in the first hour after Chat is on |
| Meet ([`meet`](../meet/README.md)) | The page of a meeting and a join are refused. A person who is in a call stays in it, and the host can still deny, remove and end |
| Drive ([`drive`](../drive/README.md), [`collab`](../collab/README.md), [`docs`](../docs/README.md)) | A public document gives `404`. The socket of a doc or a sheet does not open, and an open one closes in a minute |
| MCP ([`mcp`](../mcp/README.md)) | `tools/list` and the resources leave out the service |
| Notifications ([`notifications`](../notifications/README.md)) | The feed and the counts leave out the notifications of the service |
| Webhooks ([`webhooks`](../webhooks/README.md#endpoints-and-subscriptions)) | A new subscription is refused. The subscriptions that exist stay |

## OAuth for agents

An MCP client gets only the URL of `/mcp`. It registers itself, a person approves it for an agent,
and it gets tokens that act as that agent. The code is in `oauth-routes.ts` (the ceremonies),
`oauth-handlers.ts` (the operations) and `oauth-store.ts` (D1). It follows OAuth 2.1 with PKCE,
RFC 8414 (server metadata), RFC 7591 (registration), RFC 9728 (resource metadata) and RFC 8707
(`resource`).

These routes are ceremonies, not operations, because the client has no credential yet:

- `GET /.well-known/asterra` ([`well-known.ts`](well-known.ts)): the document that tells the Asterra app
  that a host is an Asterra instance. Its schema is `WellKnownAsterra` of the contracts. `host` is
  `ASTERRA_HOSTNAME`, or the hostname of the request when that is not set. `capabilities` is
  `{ native_bridge: 1, offline: 1 }`: the instance has the bridge of the app and offline mode. It does not show
  the setting of the organization. It has
  `access-control-allow-origin: *` and `cache-control: public, max-age=300`. The app mounts it before the
  session renewal, so it never sets a cookie. An alias host gets the 308 to the canonical host, as each path
  does.
- `GET /.well-known/oauth-protected-resource/mcp`: the metadata of `/mcp`. The `401` of `/mcp` names
  it in `WWW-Authenticate` (`resource_metadata`). A `401` for a token that is not valid also has
  `error="invalid_token"`, so the client refreshes. `GET /.well-known/oauth-protected-resource` is the
  same document for the origin.
- `GET /.well-known/oauth-authorization-server`: the server metadata. The issuer is the origin.
- `POST /oauth/register`: registration without a credential. Each client is public: it gets no
  secret and must use PKCE. Asterra replaces other values of `token_endpoint_auth_method`,
  `grant_types` and `response_types`, as RFC 7591 allows.
  - A client has 1 to 5 redirect URIs (`OAUTH_LIMITS.redirectUris`), each at most 2,000 characters.
  - A redirect URI uses `https:`, `http:` with a loopback host, or the scheme of a native app. Asterra
    refuses `javascript:`, `data:`, `file:` and other schemes that can run code or read files, and
    system handlers such as `tel:`, `intent:`, `ms-*:` and `search-ms:`. The web app sends the browser
    to the redirect URI, so a refused scheme cannot run code on this origin.
  - A redirect URI cannot have a fragment, a user name or a password.
  - Anybody can register. So each registration deletes the clients without a grant that nobody used
    for 30 days (`last_used_at` is the time of the last authorization request). It also keeps at most
    1,000 clients without a grant: above the limit, it deletes the client with the oldest use first.
    A client with a request or a grant stays. So the stored rows have a fixed limit, and a flood of
    registrations removes only unused registrations.
  - The client name is cut to 100 characters, without control characters. The approval page says that
    Asterra does not check it. `oauth.get_authorization` and `oauth.list_grants` mark their result
    `untrusted: true`, so MCP puts the untrusted notice first.
- `GET /oauth/authorize`: each error gets a `400` text page, and never a redirect. Anybody can
  register a redirect URI, so a redirect before a person acts would make this origin an open redirect
  (RFC 9700 section 4.11.2). The errors are:
  - an unknown client, or a redirect URI that the client did not register
  - a `response_type` other than `code`, or no `S256` PKCE challenge
  - a `state` of more than 1,000 characters
  - a `resource` that is not this origin or its `/mcp`

  A valid request is kept for 10 minutes (`OAUTH_LIMITS.requestSeconds`), and the browser goes to
  `/connect/<id>` in the web app. Only the agent scopes of `scope` are kept. Each new request deletes
  the expired requests and keeps at most 1,000 requests that wait for a person: above the limit, it
  deletes the oldest first. An approved request stays until its code expires, so a second use of the
  code can still revoke the grant. Only the approval and the denial send the browser to the redirect URI.
- `POST /oauth/token` (`application/x-www-form-urlencoded`), with the OAuth error format:
  - `authorization_code`: the code, its PKCE verifier, the `client_id` and the `redirect_uri` of the
    request. The code works one time, for 60 seconds. The approval moves the end of the request to the
    end of the code, so the cleanup does not delete a code that still works. A second use fails and
    revokes the grant of the first use (RFC 9700). When the second use comes before the grant exists,
    `replayed_at` records it, and the grant is revoked when it is made. The result has an access token
    for one hour, a refresh token, and `scope`: the account scopes of the agent at that time.
  - `refresh_token`: the refresh token and its `client_id`. A refresh gives a new access token and a
    new refresh token for 30 more days (rotation). The old access token stops. The replaced refresh
    token works one more time, for 60 seconds, so a lost response does not end the connection. After
    the 60 seconds, a use of the replaced token revokes the grant, because somebody else can hold a
    copy (reuse detection). The grant also keeps the token before it (`consumed_refresh_hash`), and a
    use of that token revokes the grant too. So a token that used its one more time cannot come back.
    An older token gets `invalid_grant`.

The approval is a set of operations, so the web app, REST and MCP share it. Each one is for humans
with `account.keys`.

- `oauth.get_authorization` returns a request while it waits: the client, the redirect URI and its
  host, and the requested scopes. The requested scopes change nothing: the page shows them only.
- `oauth.approve_authorization` takes `new_agent` (a name and an address) or `agent_id`. It returns
  `redirect_to`, the redirect URI with the code and the `state`. A connection only proves the identity
  of its agent ([Access of an agent](#access-of-an-agent)).
  - A new agent follows the rules of `directory.create_principal`: owners and admins only, with
    `directory.write`, and an address on a saved mail domain. The approver is the sponsor. The agent
    gets the `internal-only` policy and no API token. The insert of the agent and the approval share
    one transaction and one time, and the insert runs only while the request waits. So an expired or
    decided request creates no agent.
  - The call takes no `scopes`: a new agent gets each agent scope, and the credential of the approver must
    hold each one (`grantableScopes`).
  - A new agent reaches its own mailbox, its own drive and its own calendar, and each resource that it becomes a member of
    ([Where an agent can act](#where-an-agent-can-act)). The input is strict, and it has no `limits`: a
    call that sends `limits` gets `invalid`.
  - An agent that exists follows the rules of API tokens: its sponsor, an owner or an admin. The credential
    of the approver must hold each account scope of the agent, because the tokens act with each one.
- `oauth.deny_authorization` returns `redirect_to` with `error=access_denied` and the `state`.
- `oauth.list_grants` and `oauth.revoke_grant` follow the rules of `account.list_api_keys` and
  `account.revoke_api_key`. A revoke stops the access token and the refresh tokens at once. A new
  grant of a principal deletes its grants that were revoked or expired 30 days before.
- `OAuthGrant.scopes` of `oauth.list_grants` is always empty: a connection only proves the identity of
  its agent. `oauth_grants.scopes` and `oauth_requests.granted_scopes` store an empty list, and the Worker
  does not read them.
- A membership that a person gives to the agent, or removes, applies to the next request of each access
  token. The client needs no refresh and no new approval.

Each approval, denial, revoke, registration and token issue writes an audit line.

Known limits:

- Registration and authorization requests have no rate limit for each client address. The limits
  above keep the stored rows below a fixed number, but a flood can remove registrations and requests
  that nobody used yet. A Workers rate limit is the next layer.
- Client ID metadata documents (an HTTPS URL as `client_id`) are not supported yet. Clients use
  registration.
- The tokens are not bound to a resource: they work on `/api/v1` and on `/mcp`, as API tokens do.
- The `/mcp` endpoint refuses browser origins, so a browser-based MCP client cannot use it.

## Two-step verification

1. `account.create_totp_secret` makes a random 20-byte secret, keeps it in `totp_pending_secret`,
   and returns it once with an `otpauth://totp/Asterra:<address>` URI for a QR code. Sign-in does
   not change. A new call replaces the waiting secret.
2. `account.enable_totp` checks a code against the waiting secret. A correct code moves it to
   `totp_secret` and records its step, so that code cannot also sign in. It also ends the other
   sessions of the person, so a session that somebody else holds does not stay. A wrong code gets
   `invalid` and changes nothing. Without a waiting secret, the call gets `conflict`.
3. `account.disable_totp` removes both secrets: yourself by default, or a person that you can manage.

The web app shows the QR code and the secret as text. Recovery codes do not exist yet: after a lost
phone, an owner or an admin turns off two-step verification for the person. Nobody else manages the
credentials of the owner. The owner turns off their own in a session that still exists, or with a recovery
token: an API token with every human scope that the owner created. Setup creates no API token.

## Passkeys

A person can sign in with a passkey in place of the password and the TOTP code. With two-step verification, a passkey
is also the second step after the password. `webauthn.ts` checks the answers of
the authenticator. `passkeys.ts` has the challenges, the table and the sign-in. The browser side is in
[`apps/web`](../../../web/README.md) (`src/lib/passkeys.ts`).

A physical security key (FIDO2, for example on USB or NFC) is a passkey too. It uses the same operations, the same
table and the same sign-in. Only `kind` is different: `security_key` or `passkey`. **Add security key** in the web app
tells the browser to ask for a key and not for the device.

To add a passkey:

1. `account.create_passkey_options` returns a challenge and the values for `navigator.credentials.create`. A
   browser session sends `current_password`, as for two-step verification. The password comes first, so a wrong
   password leaves no passkey on the device.
2. The browser makes the passkey. The web app asks for a discoverable passkey and for a check of the person.
3. `account.add_passkey` checks the answer and saves the public key with a name. The challenge must be from the
   same person and the same session.

To sign in:

1. `POST /auth/passkey/options` returns a challenge. The request has no address.
2. The person selects a passkey in the dialog of the browser. The passkey names the person.
3. `POST /auth/passkey` checks the answer, and sets the session cookie. Each refusal gets the same `401`. The log has
   the reason.

The rules:

- The authenticator must check the person with a biometric or a PIN (the flag `UV`). So a passkey is two factors,
  and the sign-in asks for no TOTP code. An answer without that check is refused.
- A challenge works one time, for 5 minutes (`PASSKEY_LIMITS.challengeSeconds`). The Worker deletes it before
  it checks the authenticator data and the signature. The browser waits 4 minutes for the person
  (`PASSKEY_LIMITS.answerSeconds`), so an answer arrives before the challenge ends. A challenge for a new passkey does not sign in, and the opposite.
- `kind` comes from the transports that the browser sends (`passkeyKind`). A key has `usb`, `nfc`, `ble` or
  `smart-card`, and not `internal` or `hybrid`. Nothing proves the transports, so `kind` is for the lists only, and
  no check uses it. A browser that sends no transports gives the kind `passkey`, also for a key. A passkey from before migration `0067` has the kind `passkey`, also when it is on a key.
- The client data must name this origin, and the authenticator data must name this host. So a page of a different
  site cannot use a passkey of Asterra.
- The write of the counter and the new session share one D1 transaction. The write matches only while the passkey
  exists, the counter went up, and the person is not archived or deleted. An authenticator without a counter
  always sends 0.
- The lock after 10 failed attempts is for passwords. A passkey signs in while the lock is on.
- A person can have 20 passkeys (`PASSKEY_LIMITS.perPerson`), security keys included. An agent has none.
- `account.rename_passkey` gives a passkey a new name, for the person only. An owner or an admin gets `not_found`, as for
  an unknown id. The sessions stay.
- `account.remove_passkey` also ends the other sessions of the person, because the person can have a lost device.
  Owners and admins list and remove the passkeys of each person except the owner. Nobody adds a passkey for a
  different person.
- `account.set_password` and `account.disable_totp` keep the passkeys. If somebody else had access to an account,
  examine its passkeys too.
- `directory.delete_principal` deletes the passkeys, and an undelete brings none back. An archive keeps them, and they do not sign in until a restore.
- A change needs a credential with every human scope (`assertFullCredential`). It writes an audit line. A sign-in
  writes an `auth.sign_in` line with the credential `passkey`.
- Asterra asks for no attestation, so it does not know the model of an authenticator. Thus the browser gives the
  public key, and the Worker has no CBOR parser and no new package.

Known limits:

- A passkey belongs to one host. If the host of the instance changes, or a rebuild uses a different host, each person
  signs in with the password and adds a new passkey.
- The Asterra app has no passkeys. Its webview needs a list of the hosts in the app, and each instance has its own host.
- A security key must keep passkeys and check the person with a PIN or a fingerprint. An older key (U2F) cannot do
  this, so it does not work.
- The limit of passkey sign-ins is approximate, and each Cloudflare location counts alone. A flood from many
  networks can still write rows. The next request deletes the expired rows. A refused start still reads one row, the
  setting.

[Issue 403](https://github.com/jaredwray/asterra/issues/403) has the work that is not built yet: an account with a
passkey and no password, passkeys in the autofill of the address field, and passkeys in the Asterra app.

### A passkey as the second step

Two-step verification needs a TOTP secret. When it is on, a person with a passkey does the second step with the
passkey or with a code. The web app asks for the passkey first.

1. `POST /auth/session` with the correct password returns `totp_required` with `passkey`: a challenge and the
   credential ids of the passkeys of the person. A wrong password gets no ids. A person with no passkey gets no
   `passkey` field.
2. The browser asks for one of these passkeys.
3. `POST /auth/session` with the same address, the same password and `passkey` checks the two. The passkey must belong to
   the person of the address. Each refusal gets the same `401` as a wrong password. A body with `passkey` and
   `totp_code` gets `400`.

- The write of the counter, the clear of the failure count and the new session share one D1 transaction. A new
  password, a change of two-step verification or a remove of the passkey during the check makes the sign-in fail.
- The start needs a correct password and counts toward the sign-in lock. So it does not use the
  [limit of passkey sign-ins](#the-limit-of-passkey-sign-ins). Each new try is a new start. A person who closes the
  dialog of the browser 9 times and tries again gets the lock of 15 minutes. A sign-in clears the count.
- The audit line has the credential `password_passkey`.
- With no two-step verification, the password alone signs in, also for a person with a passkey.
- The second step with a passkey does not open the TOTP secret. So it works while the secret does not open.
- After a change of the host, the start still has the ids of the old passkeys. The browser cannot use them, and the
  person selects the code.

### The limit of passkey sign-ins

`POST /auth/passkey/options` needs no sign-in and writes one row to D1. So `countPasskeyStart`
([`passkey-limit.ts`](passkey-limit.ts)) counts each request before the write. A start above the limit gets
`rate_limited` (HTTP `429`) and writes nothing. The sign-in with a password and `POST /auth/passkey` do not count.

- An owner or an admin sets the number in **Admin › General**: 5 to 1,000 starts in one minute for each network, 60 by
  default (`PASSKEY_LIMITS.startsPerMinute`). The Worker reads it from D1 at each start, so a change applies at once.
- A network is one IPv4 address, or one /64 of IPv6 (`clientNetwork`). The people of one office often share one
  address, so an admin can set a higher number.
- The Workers rate limit `PASSKEY_START_LIMIT` counts, and Asterra stores no address. A deploy sets the limit of this
  binding to 1,000,000 units (`PASSKEY_START_UNITS`). Each start takes 1,000,000 divided by the number of the admin
  (`startUnits`). A test compares the code with `wrangler.jsonc`.
- A refused start writes a log line, without the address of the client.
- If the rate limit does not answer, the start goes on and the Worker writes an error to the log. The limit protects
  the storage. It does not prove who a person is, so its failure does not stop a sign-in.
- The key has the host, the number and the network. The instances of one Cloudflare account share the counts of a
  `namespace_id`, so the host keeps them apart. The number starts a new count after each change.
- `directory.get_sign_in_settings` (`GET /api/v1/directory/sign-in-settings`, scope `directory.read`): owners and admins
  read `{ passkey_starts_per_minute }`. A missing row reads as the default.
- `directory.update_sign_in_settings` (`POST` on the same path, scope `directory.write`): owners and admins only. The
  credential must hold every human scope (`assertFullCredential`). The last write wins. It writes an audit line with the
  new number. An agent and a service account cannot call the two operations.
- The backup of the directory copies the row (`sign_in_settings: "copy"`). A fresh start of the directory drops the
  table and replays `0069`, so the number is the default again.

## Invite links

An owner or an admin gives a new person an invite link in place of a first password. The person opens the
link, chooses a password, and is signed in. The code is in `invites.ts`. Then the web app offers a passkey and
two-step verification, and the person can skip them. These steps are the operations of the account, and they use the
new session, not the link.

- `directory.create_principal` for a human without `password` returns `invite`: the link (`url`) and its end
  (`expires_at`). The insert of the person and the insert of the invite share one transaction. A human with
  `password` gets `invite: null`.
- `directory.create_invite` makes a new link for a person. The rules:
  - Owners and admins only, with a credential that holds every human scope, because the link gives a session
    with every human scope. Nobody makes a link for the owner, also the owner from before migration `0004`, who
    can have no password. Nobody makes a link for themselves: a signed-in person uses `account.set_password`.
  - The person must have no password and no two-step verification, and must not be archived. Each other
    person gets `conflict`. An agent gets `invalid`. So a link cannot replace the password of an account.
  - The `conflict` tells the caller if the person has a password. Only owners and admins get it, and they
    can already set that password.
  - A new link replaces the earlier link of the person, in one transaction. A refused call keeps the earlier
    link.
- The link is `<origin>/invite#sdi_<43 base64url characters>`. The secret is after the `#`, so the browser
  does not send it with the request for the page, and it is not in a server log. The result shows the link
  once. Only the SHA-256 of the secret is stored, in `invites`, at most one row for each person.
- A link works one time, for 7 days (`INVITE_DAYS`).
- The page of the link sends the secret in the body of `POST /auth/invite/check` (`{ token }`). The answer
  is the name and the address of the person, and the end of the link. The page then sends
  `POST /auth/invite/accept` (`{ token, password }`). The password has the rules of `Password`.
- A link that does not work gets the same `404`: an unknown or used secret, an expired link, a link that a
  new link replaced, and a person who got a password, turned on two-step verification, or was archived or
  deleted. The accept looks up the link before it hashes the password, so such a link costs no password
  derivation. Both routes need an `Origin` header of this origin, or they get `403`.
- The accept sets the password, ends the other sessions of the person, creates a new session, and deletes
  the invite, in one D1 transaction. The write matches only while the invite is live and the person can
  still use it. So a password, a new link or an archive during the request makes the accept fail and makes
  no session, and a secret works one time. The response sets the session cookie.
- `account.set_password` deletes the invite of the person, in its transaction. `directory.delete_principal`
  deletes it too. An archive keeps it. It does not work while the person is archived, and works again after a
  restore until its end, as the tokens of the person do.
- `directory.create_invite` writes an audit line. A success of the accept writes an `auth.accept_invite` line
  with the credential `invite`.
- Known limit: a link stays live when the owner or the admin who made it loses that role, is archived or is
  deleted. That person can keep a copy of the link and use it until its end or its use. A first password from
  an admin has the same limit, without the end. `created_by` is a record only.
- Known limit: the accept does not end a session of a different person that the browser holds. The new
  cookie replaces the old one, as with a sign-in, and the old session stays until its end.
- Not built yet: an operation that stops a link without a new link, a list of the links that wait, a mail with
  the link, and a link that resets the password of a person who has one.

## Recovery

- A person who forgot the password asks an owner or an admin (`account.set_password` with
  `principal_id`).
- A person who did not set a password yet, for example after the invite link expired, asks an owner or an
  admin for a new invite link (`directory.create_invite`).
- The owner sets a new password with their own credential that holds every human scope: a session that
  still exists, or an API token that the owner created as a recovery token. Setup creates no API token, and
  nobody else manages the credentials of the owner (`canManageCredentialsOf`).
- A person who lost a device with a passkey removes the passkey in Settings, or asks an owner or an admin
  (`account.remove_passkey`). A passkey also signs in a person who forgot the password.
- The operator can still start fresh with `SETUP_TOKEN`, which deletes the directory.
- Upgrade: after migration `0004`, people keep their addresses, tokens and sessions, but they have no
  password. While `sign_in.password_set` is false, the web app shows a notice in each page and in
  Settings. A person in a kept session sets a password there. The owner can also use an own API token
  with every human scope, and then set passwords for the others, or send each of them an invite link.
- Migration `0004` keeps the old Worker working, because the deploy applies migrations while the
  old Worker runs. The old Worker reads `sign_in_email` and writes `sign_in_codes`, so both stay,
  empty. The old Worker then sends no code, but sessions and API tokens keep working, also after a
  rollback. The sign-in email values and their triggers go: a kept address without the triggers could
  let an admin who adds its domain read codes after a rollback. A later migration removes the column
  and the table.

## Authorization

Each call passes three checks:

1. **Caller kind and scopes** (the shared invoker): the operation lists the principal kinds that
   can call it and the scopes that the credential must hold. A token of a person holds the scopes that
   it was given. An API token or an OAuth connection of an agent holds the scopes of its agent. A credential
   never holds more than the ceiling of its principal kind: agents can hold only the scopes in
   `AGENT_SCOPES` of `@asterra/contracts`, which has no `account.keys` and no `directory.write`. Service
   accounts can hold only `SERVICE_SCOPES`, which also has no webhook scope. An operation accepts a
   service account only when its callers name `"service"`. A session holds
   every human scope, because only a credential with every human scope can set a password.
2. **Role and resource** (the handler):
   - Only owners and admins create, change, archive, restore and delete principals. Only the owner
     changes the owner, and nobody archives or deletes the owner or themselves.
   - An archived principal is not authenticated, with any credential.
   - Only owners and admins create and rename team mailboxes and change their members. A principal uses a team
     mailbox only as a member, or through the access of the organization. The mail handlers check this on each call.
   - Only a person changes the delegates of the own mailbox. A principal uses the mailbox of a different
     person only as a delegate. The mail handlers check the grant on each call.
   - Only the sponsor of an agent, an owner or an admin changes the agent's policy and its access
     (its scopes, `canManageAgent`). An agent never can: it has no `directory.write` scope,
     and the operations accept humans only.
   - A human manages their own credentials (tokens, password and two-step verification) and the tokens
     of the agents that they sponsor. Owners and admins manage the credentials of others, except the owner's: only the
     owner manages those, so an admin can never act as the owner. Only owners and admins manage the
     tokens, the policy and the access of a service account.
   - A new token of a person can hold only scopes that the creating credential holds, so a narrow token
     cannot mint a wider one. A new token of an agent, and a new connection of an agent that exists,
     need a credential that holds each scope of the agent.
   - A sign-in gives a session with every human scope. So only a credential that holds every human
     scope can change how a person signs in: `account.set_password`, `account.create_totp_secret`,
     `account.enable_totp`, `account.disable_totp`, `directory.create_invite`, and `directory.create_principal` for a human. A
     narrow token cannot become a full session or lock a person out.
   - Only the person turns on their own two-step verification: the TOTP operations that make or
     check a secret take no `principal_id`.
   - A browser session that changes its own two-step verification (`account.enable_totp`,
     `account.disable_totp`) must also send `current_password`, when the person has a password. So
     somebody with a stolen session cookie cannot replace the second step. Each check counts toward
     the sign-in lock. A wrong or missing password gets `forbidden`. An API token does not need it: a
     token with every human scope is the recovery credential of the owner. An owner or an admin who
     changes the sign-in of somebody else does not need it either.
   - `account.set_password` does not ask for the current password, also from a browser session.
   - A change of sign-in from a browser session commits only while that session still exists, in the
     same transaction. So a slow request from a session that a password reset ended cannot choose the
     new password or second step. It gets `unauthenticated` (`conflict` for `account.enable_totp`).
     The sessions that a change ends are deleted only when the change itself matched.
   - `account.set_password` ends the sessions of that person and clears a sign-in lock. When the
     person changes their own password in a session, that session stays. This locks out somebody who
     knew the old password.
3. **Agent policy**: `mail.send` sends nothing to an external recipient outside the policy. The message
   waits as a [pending draft](../mail/README.md#pending-drafts) for a person. With `on_policy_block: "fail"`,
   or when no person can decide, the call gets `policy_denied`, before anything is stored.
   An agent never decides a draft. The action `approve_and_allow` of a person adds the blocked addresses
   to the allowlist (`allowOutboundAddresses`), with the rights and the scope of `directory.update_agent_policy`.
   [The approval rule of a mailbox](#the-approval-rule-of-a-mailbox) is an addition to the policy: it can
   hold mail that the policy allows, and it never lets an agent reach more recipients.
   The policy belongs to the agent, so it also applies
   to mail that the agent sends from a team mailbox or from the mailbox of a person. Delivery checks queued external mail again. A
   policy that no longer allows the address, or an archived agent, fails that delivery with no retry.
   Mail that already left stays sent. `webhooks.create_endpoint` refuses a host outside the policy in
   the same way. The audit line of `directory.update_agent_policy` records the old mode, the new mode
   and the allowlist size. The old mode is the mode that this write replaced. Two changes at the
   same time record that order. The entries stay out of the log. The audit line of an agent `mail.send`
   records the mode and the external recipient count.

A lasting effect, such as a webhook, records the credential that made it (`credentialBinding`): the
API token, the OAuth grant (`AuthContext.grantId`) or a session. `credentialState` tells if that
credential still works: `live`, `archived` (a restore makes it work again) or `ended` (the principal
was deleted, or the token or the grant was revoked or expired). A session binding ends only with its
principal.

A live connection, such as the socket of a chat room, keeps a reference to its credential
(`credentialRef`): the SHA-256 of the session cookie, the id of the API token, or the SHA-256 of the
OAuth access token. `checkCredentials` tells for a list of references what each credential can do
now, with one query. It uses the rules of `authenticate`. So a sign-out, the idle limit or the absolute
limit of a session ([Session lifetime](#session-lifetime)) ends a session reference, and
the expiry or the refresh of an OAuth access token stops the reference of that token. The answer for
such a token is `renew` while its grant works: the client can get a new token. A reference does not keep
the access of the agent: each call reads the membership.

A change with the session cookie must come from this origin (`Origin` header), because SameSite=Lax
alone does not stop each cross-site request. `/mcp` accepts API tokens and OAuth access tokens only.

An OAuth access token acts as an agent, with the account scopes of the agent, never more than the agent
ceiling, and with its memberships. An agent cannot call the `oauth.*` operations, change a membership of a
team mailbox, or change its own policy. So it cannot approve a connection for itself or widen its own
access.

`account.whoami` returns `missing_scopes` (`missingScopes`): each scope of the ceiling that the
credential does not hold, with the operations of the caller kind that need it. For an agent, an operation
that a membership can give is not in the list. MCP lists only the tools that a credential can call, so
without this list an agent cannot know that a tool exists.
Delegated tokens (OAuth for MCP clients that act for a human) do not exist yet. Until then, a
narrow API token is the way to give a client less than the full access of a person.

Not built yet: recovery codes for two-step verification, a notice to the person when an admin
changes their sign-in, "sign out everywhere" without a new password, a sign-in limit by client
address, and the migration that removes `sign_in_email` and `sign_in_codes`.

## Audit

Each change and each refused change writes an `audit: true` line to Workers Logs (`op`, `actor`,
`actorKind`, `credential`, `target`, `result`, `requestId`). The hash-chained audit log in R2
replaces this later. `actorKind` is `service` for a service account. A service account also has its own
activity log in its `PrincipalDO` ([Service accounts](#service-accounts)).

## Webhook scopes

`mail.webhooks`, `chat.webhooks` and `drive.webhooks` let a caller manage subscriptions for that product.
Endpoint operations accept any one of those scopes.
`webhooks.read` lists the endpoints that the caller owns, and the subscriptions of those endpoints.
It does not create, change, delete, rotate or test an endpoint.
It does not return a signing secret.
Migration `0053` gives `webhooks.read` to each agent (`service = 0`).
A service account does not get it.
A live token of a person that holds each human scope from before the migration gets the scope too.
A narrow token stays narrow.
A list that is not a JSON array does not change.
A second run changes nothing.
A credential that does not hold `webhooks.read` cannot create an agent. The call gets `forbidden`.
An OAuth token reads the account scopes on each call.
The agent needs no new approval after the migration.
An MCP client with a stored tool list must connect again, or wait up to 5 minutes.
A reconnect does not add a webhook write scope.
The write scopes stay as they were at the creation of the agent.
Migration `0011` adds `chat.webhooks` only to a live human token that already holds every human scope of that time.
Migration `0013` adds `drive.webhooks` the same way, for the 14 human scopes that exist before it.
A narrow token keeps its scopes. Since migration `0027`, an agent holds its account scopes, and a new agent gets each agent scope, also each webhook scope.
`chat.webhooks` does not include `chat.read`. So the chat POST of a subscription of a person has the message text only when its credential and the credential of its endpoint hold `chat.read` now. For a subscription of a sponsor for its agent, the two credentials must hold `account.keys` and each account scope of the agent ([Message text](../webhooks/README.md#message-text)). `credentialState` gives the scopes of the credential now for this check.
The fresh directory reset replays `0013`. Principal deletion removes the endpoint rows and the subscription rows in the same transaction.

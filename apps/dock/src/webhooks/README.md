# `webhooks` module

An endpoint is a URL outside Asterra. A subscription chooses one event and one target for that URL.
Mail, Chat, Drive and Calendar use the same signature, the same queue and the same retry rules.
Each product exposes its own subscription operations. Endpoint operations are shared.

| File | Purpose |
| --- | --- |
| `endpoints.ts` | Endpoint records, the owner check and the scope check |
| `subscriptions.ts` | Subscription records and the target check |
| `store.ts` | The D1 rows and the delivery state |
| `legacy.ts` | A copy of rows that the previous Worker inserts after migration `0013` |
| `url.ts` | Public HTTPS URLs and the outbound policy of an agent. `docs.import_image` uses the same rules (`publicUrlProblem`, `outboundHostAllowed`) |
| `delivery.ts` | The `soldock-webhooks` consumer, the signed POST and the retries |
| `events.ts` | MCP Events: the event catalog, `events/subscribe` with the callback verification, and `events/unsubscribe` |

The module depends on `platform` and `identity`. Chat delivery also checks the room through `CHAT_ROOM`.
Drive membership is a query on D1. The module does not import `drive`.
Other modules import `index.ts` only.

## Events

| Event | When Asterra sends it |
| --- | --- |
| `mail.inbox.updated` | New mail arrives in an inbox. Spam, a label and an archive send nothing |
| `chat.message.created` | A member posts a message. The author gets no POST |
| `chat.message.updated` | The author edits a message |
| `chat.message.deleted` | The author or the room owner deletes a message. A read marker sends nothing |
| `drive.item.created` | An item is created, also a copy and an item that arrives from another drive |
| `drive.item.updated` | An item changes, also a doc or a sheet |
| `drive.item.moved` | An item moves inside a drive, or leaves for another drive |
| `drive.item.trashed` | An item goes to the trash |
| `drive.item.restored` | An item leaves the trash |
| `drive.item.deleted` | An item is deleted |
| `drive.item.shared` | A person gets access to an item |
| `drive.item.unshared` | That access ends |
| `drive.members.changed` | The members of a shared drive change |
| `drive.deleted` | A shared drive is deleted |
| `calendar.*` | A committed change of a calendar: seven event names ([Calendar](../calendar/README.md#changes)) |

A star sends nothing. Meet and Slides have no event yet.
Directory changes have no event. A webhook must not leak the list of the organization.
The POST has ids and a URI. It has no mail, no message text and no file content. A calendar POST has ids and a
cursor, and no title, time or answer.
A chat POST also has the reason, the author and the version of the message ([Chat events](#chat-events)).

## Chat events

A member of a busy room gets many messages that are not for it. For an agent, each POST can start a
turn of a model. So a chat subscription has a filter, and each chat POST has facts for a decision
before a read.

| Reason | When |
| --- | --- |
| `author` | The target wrote the message. Only a delete by a different member has this reason, because the changes of the target send nothing to it |
| `mention` | The message mentions the target, or a group (`@here`, `@channel`), also in a reply outside the room list |
| `dm` | The message is in a direct message |
| `thread_reply` | The message is a reply in a thread that the target follows |
| `room` | The target is a member of the room, and no other reason applies |

The first reason of the table that is true applies (`CHAT_EVENT_REASONS`).
The room object finds the reason of each member in the transaction of the change (`chatEventReasons`), and stores it in the event.
A later change of a follow does not change the reason of an event that waits.
The reason of an edit comes from the content after the edit.
The reason of a delete comes from the content before the delete, because a deleted message has no content.

The filter of a subscription is `all` or `addressed` (`CHAT_WEBHOOK_FILTERS`, column `chat_filter`).
`all` sends each message of a joined chat. `addressed` sends only an event whose reason is not `room`.
So the owner of a room that deletes a message of the target sends a POST with each filter.
The fan-out applies the filter, so a message that is not for the target makes no delivery job and no POST.
Without `filter`, a new subscription for an agent gets `addressed`, and one for a person gets `all` (`defaultChatWebhookFilter`).
A subscription records if its creator set the filter (column `chat_filter_explicit`).
A refresh of MCP Events without `filter` keeps a filter that the client set, and gives each other subscription the default of the caller.
The client sends a refresh on its own schedule, and the row of an old OAuth connection or an old URL has no refresh.
Without a refresh, such a row of an agent from before the filter sends each message until its end, 24 hours at most.
So at the deploy, migration `0023` gives `addressed` to each subscription of MCP Events for an agent with `all` and a filter that is not set.
A signed webhook has no refresh, and migration `0023` does not change it.
So a signed webhook from before the filter keeps `all`.
Before each POST, the consumer also checks the notification level and quiet hours of the target.
This applies to signed webhooks and MCP Events callbacks, including retries.
For example, a room set to `mentions` sends only events with the `mention` reason, even with an `all` subscription.
No operation changes the filter of a webhook subscription. Delete the subscription and create it again.
`chat.list_addressed` and the MCP resource `chat.addressed` use the same reasons: they have each change whose reason is not `room` ([Chat](../chat/README.md#the-changes-for-a-principal)).

A subscription of MCP Events can name one room (`room_id`). Then only that room sends its events, with one exception.
An event with the reason `mention` does not depend on the room that the client named:

- A subscription without a room, or with the room of the event, gets the event, as before.
- A credential that has no such subscription gets the mention at its first subscription for a different room.
  The first subscription is the one with the lowest sequence.
- Each other reason stays in its room: a direct message and a reply in a followed thread go only to a
  subscription without a room, or with their room.
- So one credential gets one POST for the event. Each POST can start a turn of a model, and two POSTs can give two answers.
- The `room_id` in `data` is the room of the message, not the room of the subscription.
- The notification level of the target for the room of the message still applies. A room with the level `none` sends nothing.

The fan-out selects the subscriptions (`chatReceivers` in `delivery.ts`). A client that asks to monitor one room
does not lose a mention in a different room that the target is a member of.
A signed webhook has no room, so this rule changes nothing for it.

The `data` of a chat POST also has these fields. They are not content:

- `reason`: the reason of the table.
- `author_id`: the principal that wrote the message. For a delete, this is the author, not the principal that deleted the message.
- `version`: the version that the message got from the change. It is a version of the room. A receiver whose last `chat.list_messages` result has a `version` that is not lower has a read that is not older than the event.

## Endpoints and subscriptions

Migration `0013_webhook_endpoints.sql` creates `webhook_endpoints` and `webhook_subscriptions`.
It copies each old row into one endpoint and one subscription. The subscription keeps the old id.
The old tables `webhooks` and `chat_webhooks` stay. The previous Worker can still write them.
An update trigger copies a column only when that column changed.
It does not set a disabled endpoint back to active.
A delete trigger removes the subscription. There is no insert trigger.
`adoptLegacyWebhooks` copies a row that the previous Worker inserts after the migration.
A chat message copies those rows and reads the sequence in one batch.
A row that commits after that batch gets a later sequence.
A drive change stores the last subscription sequence before the change commits.
A subscription that starts later does not get that event.
A shared drive delivery uses the member list from the event.
A job with no list sends nothing.
A shared drive subscription asks the drive object for membership. The index can be behind.
A later change drops the old tables. A rollback after this Worker runs is a fix forward.

The endpoint holds the URL, the label, the signing secret, the auth key, the custom header and the signature scheme.
The subscription holds the event, the target, its own credential and, for Chat, the filter.
The POST needs the secrets, so D1 keeps them in a form that the Worker can read. A result never shows a
stored secret. See [Secrets at rest](#secrets-at-rest).
One creator can have 20 endpoints.
One creator can have 10 subscriptions of one event.
One target can have 20 active subscriptions of one event.
A disabled endpoint does not fill that count.

`webhooks.create_endpoint`, `webhooks.list_endpoints`, `webhooks.update_endpoint` and `webhooks.delete_endpoint` need one of `mail.webhooks`, `chat.webhooks` or `drive.webhooks`.
The owner, the creator and a person who manages the agent that owns an endpoint can change or delete it ([Owner of an endpoint](#owner-of-an-endpoint)).
A credential that cannot use any subscription of an endpoint does not see that endpoint.
A credential that lacks the scope of one subscription cannot change the endpoint. The error is `forbidden`.
A disabled endpoint does not start again, and it accepts no new subscription. Delete it and create a new one.

Mail subscriptions use `mail.webhooks`. The target is your mailbox, a team mailbox where your membership has `mail.read`, or an agent that you sponsor.
Chat subscriptions use `chat.webhooks`. The target is you, or an agent that you sponsor.
Drive subscriptions use `drive.webhooks`. The target is your drive, a shared drive that you belong to, or the drive of an agent that you sponsor.
A sponsor cannot subscribe to a shared drive only because an agent belongs to it.
Calendar subscriptions use `calendar.webhooks`, and the create also needs `calendar.read`. The target is your own calendar only.
The sponsor, an owner or an admin can list and delete the mail, chat and drive subscriptions of an agent. They cannot list or delete its calendar subscriptions.
They can delete an endpoint that the agent owns ([Owner of an endpoint](#owner-of-an-endpoint)). That delete stops each subscription of the endpoint, also a calendar subscription. They see only the number of the subscriptions.
`webhooks.list_endpoints` uses the list of all products (`DOMAINS` in `endpoints.ts`) to find a credential that holds each webhook scope. A credential without `calendar.webhooks` does not see an endpoint that has only calendar subscriptions.
A [service account](../identity/README.md#service-accounts) has no webhooks: its tokens hold no webhook scope, and its sponsor cannot subscribe for it.
A delivery to a subscription for a service account stops with `access_lost`.
An agent holds its scopes, not its key or its OAuth connection ([Access of an agent](../identity/README.md#access-of-an-agent)).
An agent with `chat.webhooks` can create a chat subscription, which covers each room that it is a member of.
A manager of a shared drive, an owner or an admin can list and delete each subscription of that drive.
Only the creator, and the owner of the endpoint, can delete a subscription of their own mailbox or their own drive.
The web app does not list endpoints on Settings.
The page of an agent in Admin › Members lists each webhook that gets an event of that agent, and each webhook that the agent owns.
A shared mailbox card and a shared drive card list the webhooks that get an event of their target.
Each row names the owner of the webhook.
The sponsor creates a webhook on the page of the agent. The agent is the owner of that webhook.
An endpoint with no subscription stays on that page, so the sponsor can delete it.

### Owner of an endpoint

An endpoint has a creator and an owner (`created_by`, `owner_id`).

- The creator is the principal that made the endpoint. Each POST checks the credential and the access of the creator ([Delivery](#delivery)).
- The owner is the principal that the endpoint is for. Without `owner_id` in `webhooks.create_endpoint`, the creator is the owner.
- A sponsor can set `owner_id` to an agent that the sponsor sponsors (`ownerFor`). This is the rule of a subscription for an agent.
  An owner, an admin and an agent cannot name a different owner.
- The owner does not decide the events. Each subscription names the target whose events it sends.

| Caller | Sees the endpoint in full | Changes and deletes it | Adds a subscription | Sets the owner |
| --- | --- | --- | --- | --- |
| The creator | Yes | Yes | Yes | Yes |
| The owner, when a sponsor created the endpoint for it | Yes | Yes | No | No |
| The sponsor of the agent that owns it, an owner or an admin, with `account.keys` | Yes | Yes | No | No |
| Each other caller | No | No | No | No |

- `opensEndpoint` has the rule of the first two columns. A caller who cannot open an endpoint gets `not_found`.
- A person who manages an agent can create a key of that agent (`canManageCredentialsOf`). So the endpoints of the agent hide nothing from that person.
  The credential of that person must hold the `account.keys` scope (`managesEndpointsOf`). Only that scope creates a key.
  A narrow key or an OAuth app without the scope gets `not_found` for the endpoint, `forbidden` for the list, and only the origin in a subscription list.
- Each POST checks the access and the credential of the creator. So only the creator adds a subscription. A different caller who can open the endpoint gets `forbidden`.
- The receiver of the owner gets each POST of the endpoint. So the owner can list and delete each subscription of the endpoint.
- `webhooks.list_endpoints` gives the endpoints that the caller owns, and those that the caller created for an agent.
  With `principal_id`, it gives the endpoints that an agent owns, to a person who manages that agent.
  Each endpoint of the list has `subscription_count`: its subscriptions of each product, active or disabled.
- A subscription list without a target gives the subscriptions of the endpoints that the caller created or owns.
  A list for a target shows an endpoint in full to its creator, to its owner and to a person who manages the agent that owns it.
  Each other viewer gets only the origin of the URL, and no delivery state.
- `webhooks.update_endpoint` with `owner_id` gives an endpoint to an agent that the creator sponsors, or takes it back. Only the creator can do this.
  The new owner sees the URL and each subscription of the endpoint.
- An endpoint that a sponsor creates without `owner_id` stays hidden from the agent. Its URL can hold a token.
- The sponsor selects the URL of an endpoint for an agent. The creator is a person, so the outbound policy of the agent does not apply to it.
  No operation changes the URL of an endpoint, so the agent cannot send its events to a different host.
- Each POST sends the auth key and the custom header. An agent could put text in them and send it to the host of the sponsor.
  So `webhooks.update_endpoint` lets an agent set an auth key or a header only when its outbound policy allows the host. Else the result is `policy_denied`.
  The agent can change the label and the signature scheme, remove the key or the header, and delete the endpoint.
- A change or a delete by a caller who is not the owner writes the owner in the audit line (`owner`).
  The line of a take back names the agent that was the owner.
- `directory.delete_principal` of an owner gives the endpoint back to its creator. The endpoint can have a subscription of the creator.
- Migration `0049` adds `owner_id` and its index. NULL means that the creator is the owner.
  The previous Worker does not read the column. It shows an endpoint only to its creator.

## Delivery

The queue `soldock-webhooks` carries version 1 jobs. `webhookId` in a delivery job is the subscription id.
A job from the previous Worker has no `eventType`. That job is `chat.message.created`, and its event id is the message id.
An edit or a delete uses the event id `<message id>:<version>`. The body `message_id` stays the message id.
A reply in a thread has `parentId` in its jobs, and its body has `parent_id`: the message that it replies to.
A chat event job has the reason of each recipient, `authorId` and `version`. A delivery job has the reason of its target.
A chat job from the previous Worker has none of them. Its POST leaves the three fields out, and a subscription with the filter `addressed` gets nothing for it.
So the payload schema of MCP Events has the three fields as optional. A later change can make them required.
A job with a reason that this Worker does not know is valid, and sends as a job with no reason (`knownReason`). So a rollback after a new reason sends no job to the dead letters.
The previous Worker does not read the filter. During a deploy, it can send a message that is not for the target to a subscription with the filter `addressed`.
Mail jobs stay the same. The mail body has no `endpoint_id`.
A calendar job (`calendar_event`, then `calendar_delivery`) has the ids of one change of the feed of a `CalendarDO`. Its `eventId` is the id of the change, so a job sent again has the same `webhook-id`. The fan-out sends nothing to a subscription from after the change. The POSTs of two changes can arrive in a different sequence, so a receiver that needs the sequence uses the `cursor` and `calendar.list_changes`.

Five failed deliveries in a row disable the endpoint. One success sets the count to 0.
HTTP 410, a revoked endpoint credential, or a refused outbound policy also disables the endpoint.
A lost target, or a revoked subscription credential, disables that subscription only.
Mail still joins a new event to a retry that waits. That join stays on one mail subscription.
An archived creator gets no POST. The endpoint stays active.

When the creator is an agent, the consumer also reads the access of the agent again before each POST (`checkDelivery`).
Nothing changes the account scopes of an agent after its creation now. An agent from before migration `0033` possibly lost a webhook scope before the deploy.

- The agent must hold the webhook scope of the product (`webhookScope`) on its account. If it does not, the subscription stops with `access_lost`.
- The check of the target is the check of a membership, for a person and for an agent. A team mailbox needs `mail.read` in the membership. A shared drive or a room needs the creator in its members.
- A subscription that a person creates, also for an agent that the person sponsors, does not get this check.
- A calendar subscription is for the own calendar of its creator only. A different target, or an agent without `calendar.read`, stops it with `access_lost`.

This check also applies to MCP Events (see [MCP Events](#mcp-events)).

The header `webhook-id` is `<event id>_<subscription id>`. A retry keeps that id.
The default signature is Standard Webhooks. See [Mail](../mail/README.md#webhooks) for the steps.
D1 uses at most 91 bound values: one page of the chat fan-out has 88 members. The chat fan-out puts the event type in the SQL text after a check.
One queue batch has at most 100 jobs.

### Signature scheme

Some receivers verify only the signature form of Stripe, and have no setting for Standard Webhooks.
So an endpoint has a signature scheme (`WEBHOOK_SIGNATURE_SCHEMES`, column `signature_scheme`).
`webhooks.create_endpoint` and `webhooks.update_endpoint` set it with `signature_scheme`.

| Scheme | `webhook-signature` | Signed text | Key |
| --- | --- | --- | --- |
| `standard` (the default) | `v1,<base64>` | `<webhook-id>.<webhook-timestamp>.<body>` | The bytes of the base64 after `whsec_` |
| `stripe` | `t=<webhook-timestamp>,v1=<hex>` | `<webhook-timestamp>.<body>` | The full text of the secret, with `whsec_` |

- The two schemes use HMAC-SHA256 and the same signing secret. A change of the scheme keeps the secret.
- The headers `webhook-id` and `webhook-timestamp` are the same for each scheme. The scheme `stripe` does not sign the id.
- A change applies to each later POST, also to a retry that waits.
- A result shows the scheme only to a caller who can open the endpoint ([Owner of an endpoint](#owner-of-an-endpoint)). A different viewer gets `standard`.
- A subscription of MCP Events always has `standard`: its protocol specifies Standard Webhooks.
- During a deploy, the previous Worker can run a queue job. It does not read the column, so it signs that POST as Standard Webhooks.
- After a rollback, the previous Worker signs each POST as Standard Webhooks. A receiver of the scheme `stripe` refuses them.
  After 5 failed events in a row, the endpoint is disabled, and a disabled endpoint does not start again.
  See [Self-hosting](../../../../docs/self-hosting.md#webhook-signature-scheme).

## MCP Events

An MCP client can subscribe to an event with `events/subscribe` on [`/mcp`](../mcp/README.md#events).
ChatGPT does this for a Work chat or a dot. The client gives the callback URL and the signing secret.
`createEventSubscriptions` implements `EventSubscriptions` of `platform`, and the composition root
gives it to the MCP adapter. The events are the webhook events of the table above. The catalog is
`mcpEventList` in [`@asterra/contracts`](../../../../packages/contracts/README.md).

| Event | Arguments | `data` of a POST |
| --- | --- | --- |
| `mail.inbox.updated` | `mailbox_id`: your mailbox (the default), a team mailbox that you belong to, or the mailbox of an agent that you sponsor | `mailbox_id`, `uri` |
| `chat.message.created`, `chat.message.updated`, `chat.message.deleted` | `room_id`: one room that you are a member of. Without it, each room that you are a member of. With it, a mention of you in a different room still sends the event ([Chat events](#chat-events)). `filter`: `all` or `addressed` ([Chat events](#chat-events)). The default is `addressed` for an agent and `all` for a person | `room_id`, `message_id`, `reason`, `author_id`, `version`, `uri`, and `parent_id` for a reply in a thread |
| `drive.item.*` | `space_id`: your drive (the default), a shared drive that you belong to, or the drive of an agent that you sponsor | `space_id`, `item_id`, `uri` |
| `drive.members.changed`, `drive.deleted` | `space_id`: a shared drive that you belong to | `space_id`, `uri` |
| `calendar.*` (seven names) | `calendar_id`: your own calendar, the default and the only allowed value. The credential also needs `calendar.read` | `calendar_id`, `event_id`, `change_id`, `occurrence_id`, `revision`, `actor_id`, `cursor` |

A subscription of MCP Events is one row in `webhook_endpoints` with `protocol = 'mcp_events'` and one
row in `webhook_subscriptions`. So the fan-out, the queue, the access checks before each POST, the
retries and the rules that disable an endpoint are those of each webhook. These rules are different:

- **Identity.** The id is `sub_` and the SHA-256 of the principal, the credential, the URL, the event,
  the target and the room. The same call again refreshes the subscription. A different key or a
  different OAuth connection of the same principal gets a different id, so it cannot stop the
  subscription. The id is the `id` of the subscription row. The filter of Chat is not a part of the
  id. A refresh with a filter changes the filter. A refresh without `filter` keeps a filter that the
  client set, and gives each other subscription the default of the caller. So a subscription of an
  agent from before the filter gets `addressed`, one URL never gets one message from two subscriptions
  that differ only in the filter, and `events/unsubscribe` finds the subscription with each filter.
- **Access.** The credential needs the webhook scope of the product. The target rules are those of the
  subscription operations. The outbound policy of an agent must allow the host of the URL. The
  default policy `internal-only` allows no host, so a sponsor adds the host first.
- **Secret.** The client gives it: `whsec_` and the base64 of 24 to 64 bytes. No result shows it.
- **Callback URL.** The URL has the rules of each webhook URL (`url.ts`): `https`, the default port, a
  public host name, no IP address, no user name and not the host of the deployment. Each POST refuses
  a redirect. The MCP Events text of OpenAI asks a server to resolve the host and to connect to the
  address that it examined. A Worker cannot select the address of a `fetch`, so Asterra does not do
  this. A Worker also cannot reach a private network of the operator, and the POST has no content.
- **Verification.** Before Asterra stores a subscription, it sends a signed POST with
  `{"type":"verification","challenge":"…"}` and a `webhook-id` that starts with `msg_verification_`.
  The receiver must answer 2xx in 10 seconds, with at most 4 KiB of JSON that has the same
  `challenge`. Asterra compares the two values in constant time. A receiver that passed needs no new
  POST for 5 minutes, for the same principal, URL and secret. A failure stores nothing. One principal
  can cause 100 verification POSTs in one hour. A caller can change the secret or the path for each
  call, so this count, not the 5 minutes, limits the POSTs to a host. More get the error `rate_limited`.
- **Life.** A subscription lives 24 hours, or `ttlMs` when the client asks for less. The shortest life
  is one minute. `ttlMs: null` asks for no end, and gets 24 hours. `refreshBefore` is the end. After
  the end, the fan-out makes no job and a retry sends nothing. A refresh starts a subscription again,
  also one that an endpoint rule disabled, because the receiver passed the verification again. An
  `events/subscribe` that creates a subscription also deletes each subscription of MCP Events that
  expired more than one day before, and each endpoint of MCP Events that has no subscription. A
  refresh deletes nothing.
- **New secret.** A refresh with a different secret needs a new verification. For 5 minutes, each POST
  has the signature of the new secret and of the old secret, with a space between them. The first
  refresh after that time deletes the old secret.
- **POST.** The body is `{"eventId", "name", "timestamp", "data", "cursor": null}`. `eventId` is
  `<event id>_<subscription id>`, and `webhook-id` has the same value. `X-MCP-Subscription-Id` has
  the subscription id. A retry keeps the `eventId` and has a new time and a new signature. An answer
  of 413 ends that event without a retry. An answer of 410 disables the endpoint, as for a webhook.
  An event from before the subscription was created sends nothing. So a retry that waits on the queue
  does not go to a subscription that the client stopped and then created again with the same id.
- **Limits.** One principal can have 50 subscriptions that did not expire. One event of one target
  can make 20 POST requests, with its webhook subscriptions. For Chat, one message goes to the
  subscriptions for all rooms and to those for its room. So the limit counts the subscriptions for all
  rooms and the largest group for one room (`targetLoadSql`). A subscription for a different room
  fills nothing. A mention of the target can also go to a subscription for a different room
  ([Chat events](#chat-events)). The fan-out stops these jobs at the limit of the target, so one event
  still makes at most 20 POST requests. A subscription that expired fills no limit, also not the limit of a target for a
  webhook subscription. A refresh examines the two limits again, so a subscription that expired
  cannot start again above a limit.
- **Events from your own changes.** A chat event does not go to its author. A drive event also goes to
  the principal that made the change, and mail to your own address is new mail. A client that changes
  a drive when it gets a drive event can make a loop.

The webhook operations do not show a subscription of MCP Events, and they cannot change it. It does
not fill the limits of the endpoints and the subscriptions of its creator. So Settings and the agent
panel do not show these subscriptions yet. To stop one, the client calls `events/unsubscribe`, or a
person revokes the key or the OAuth connection. `directory.delete_principal` deletes them.

`events/subscribe` and `events/unsubscribe` write an audit line (`mcp.events_subscribe`,
`mcp.events_unsubscribe`). An `events/subscribe` that gets `forbidden` or `policy_denied` writes a
line with `result: "denied"`, as a refused operation does. Each refusal also writes a log line in the
[MCP adapter](../mcp/README.md#events), with the error code and the error message. During a deploy,
the previous Worker can run a queue job. It sends a row of MCP Events in the webhook form, and it does
not read the end of a subscription.

## Secrets at rest

Each write seals the signing secret, the auth key and the value of the custom header with the Worker secret
`ENCRYPTION_KEY` (`sealSecret` of [`platform`](../platform/README.md#secrets-at-rest)). D1 never holds them
as plaintext.

- Without `ENCRYPTION_KEY`, `webhooks.create_endpoint`, a change of the auth key or the header, and
  `events/subscribe` fail with `unavailable`. `events/subscribe` stops before the challenge to the receiver.

- The columns are `webhook_endpoints.secret`, `previous_secret`, `auth_key` and `header_value`. The seal binds
  each value to the id of its endpoint, so a value that SQL copies to a different endpoint does not open.
- Only a delivery opens them.
- A sealed secret has a random IV, so SQL cannot compare two secrets. `events/subscribe` opens the stored
  secret and compares it in the Worker.
- When a value does not open, no POST goes out. The delivery fails with `secret_unreadable`, without a
  retry, and it counts as a failed event. `last_error` shows the code.
- A previous secret of MCP Events that does not open only loses its signature.
- The old tables `webhooks` and `chat_webhooks` keep their plaintext secrets. The Worker does not write
  them. The copy into `webhook_endpoints` (`legacy.ts`) is in SQL, so a copied row is plaintext. Such a
  value does not open, so the copied endpoint sends no POST (`secret_unreadable`).

## Data inventory

| State | Where | Notes |
| --- | --- | --- |
| Endpoints | D1 `webhook_endpoints` | The creator, the owner, the credential, the URL, the label, the secret, the auth key, the header and the failure count. `ENCRYPTION_KEY` seals the secret, the auth key and the header value (see [Secrets at rest](#secrets-at-rest)). Migration `0013`. Migration `0014` adds the protocol, the secret that a refresh replaced, and the time of the last verification. Migration `0046` adds the signature scheme. Migration `0049` adds the owner |
| Subscriptions | D1 `webhook_subscriptions` | The endpoint, the product, the event, the target, the credential and the mail retry marker. The chat sequence is the row id. Migration `0014` adds the end of a subscription and the room of a chat subscription. Migration `0016` adds the filter of a chat subscription. Migration `0021` records if the creator set the filter. Migration `0023` gives `addressed` to each chat subscription of MCP Events for an agent with `all` and a filter that is not set. Migration `0041` builds the table again with the domain `calendar`, with the same rows, sequences, indexes and mirror triggers |
| Verification counts | D1 `mcp_event_verifications` | For each principal: the start of the current hour and the number of verification POSTs in it. Migration `0014`. `directory.delete_principal` deletes the row |
| Old mail rows | D1 `webhooks` | Kept for the previous Worker. `migrated` marks a copied row |
| Old chat rows | D1 `chat_webhooks` | Kept for the previous Worker. `migrated` marks a copied row |
| Jobs | Queue `soldock-webhooks`, dead letters in `soldock-webhooks-dlq` | Ids and times only. No content and no secrets |

`directory.delete_principal` deletes the subscriptions of that target, then the endpoints that the principal created. An endpoint that a different principal created for it goes back to its creator.
A fresh start drops the new tables and the old tables before the principals.
Backups do not exist yet.

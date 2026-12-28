# `platform` module

> Status: **started** (HTTP plumbing, ids, crypto helpers, logs, the operation invoker, the change-feed types and the event subscription types). The rest is not built yet. Keep this README current as the module grows; it is the module's contract.

| | |
| --- | --- |
| **Purpose** | Cross-cutting runtime services every domain uses: HTTP plumbing, errors, IDs, config, logging, metrics, blob store and blob index, jobs/queues/workflows, outbox, events, the `AsterraObject` base class, search framework. |
| **Owns** | Blob store (opaque keys in R2 `blobs`) and `BlobIndexDO` (dedup + refcounts, 256 shards) with blob GC; `AsterraObject` (migrations, `changes`, outbox, idempotency); the object registry. |
| **Depends on** | Nothing in `apps/dock/src` (imports no domain). May import `packages/contracts`. |
| **Operations** | — |
| **Data inventory** | `BlobIndexDO` shards; R2 `blobs`; D1 `objects` registry; `TestObject` (tests only). Backups: `platform/backup` has the export pages, the staged restore of an object (with the `source` and the `hold` of a rebuild, and the allowed triggers of a class), the snapshot export of the D1 directory (`d1-export.ts`, D1 tables `__backup_export` and `__backup_export_rows`), the staged restore of the D1 directory (`d1-restore.ts`, D1 tables `__backup_state` and `__restore_*`) and the backup rules (`BackupTables`). The `backups.*` operations live in `archive`. Interim: `admin.objects.restore_to_time` (native PITR). |

Public surface: `index.ts` only. Other domains must not import files from this folder directly.

## What exists

- `http/request-id.ts`: Hono middleware giving each request a server-generated id (`c.var.requestId`, `x-request-id` header). The answer to a WebSocket upgrade keeps its socket, so it gets no header.
- `http/cursor.ts`: the cursor of a list with pages: base64url of the JSON of the sort key of the last item. Chat and the directory use it.
- `http/problem.ts`: RFC 9457 problem details (`application/problem+json`), the error envelope for every Worker-owned path.
- `ids/ids.ts`: `newId(prefix)`, prefixed time-sortable ids (`<prefix>_<26 Crockford base32 characters of a UUIDv7>`).
- `crypto/crypto.ts`: SHA-256 (also of a stream, with `DigestStream`), HMAC-SHA256, random tokens, base64 and a constant-time secret comparison.
- `crypto/seal.ts`: `sealSecret` and `openSecret`, the encryption at rest of the secrets that the Worker reads back. See [Secrets at rest](#secrets-at-rest).
- `http/download.ts`: the answer of a download under `/dl/`: one range at most (`206`, `416`, `If-Range`), `Content-Disposition` with the name in UTF-8, and the headers that keep user content inert on the origin (`nosniff`, a policy with `sandbox`, `private, no-store`, `same-origin` resource policy). Only a type that the server found in the bytes shows inline.
- `http/public-fetch.ts`: the guard of a fetch of a web address from outside (link previews). The host is a DNS name. Each A and AAAA address from DNS over HTTPS at Cloudflare must be public, each redirect gets the same checks, and the fetch has a limit of time and of bytes. The caller adds its own checks of each address, such as the outbound policy of an agent.
- `media/image.ts`: the type and the size in pixels of a PNG, JPEG, GIF or WebP file, from its bytes.
- `media/sniff.ts`: the type of a file from its first 4 KiB, and the types that a page can show inline (`INLINE_TYPES`).
- `log/log.ts`: structured JSON logs, and `audit()` lines (`audit: true`) until the audit log in R2 exists. A line of a change in a resource of a different principal names it: `mailbox`, `space` or `calendar`. `actor` is then the delegate or the member that acted.
- `operations/errors.ts`: `OperationError`, an expected failure with a code from the error catalogue in `@asterra/contracts`.
- `resources/watch.ts`: `ResourceWatcher` and `WatcherMap`, the change feed of each resource kind. A domain module implements it, and the MCP adapter uses it for `subscriptions/listen`. A feed can give the facts of a change (`ChangeFacts`): ids, a reason and a version. Only a chat feed adds content: the plain text of a message and its `untrusted` mark.
- `events/subscriptions.ts`: `EventSubscriptions`, the subscriptions of MCP Events, and `EventCallbackError`. The `webhooks` module implements it, and the MCP adapter uses it for `events/list`, `events/subscribe` and `events/unsubscribe`.
- `operations/invoke.ts`: `invokeOperation()`, which REST and MCP share. It checks the caller kind and the scopes, refuses input with more than 64 levels of objects and lists (a schema reads its input with recursion), validates the input, runs the handler, validates the output (which also drops undeclared fields) and audits refused changes, and the refused calls of an operation with `auditDenied` (a read of sensitive data). When the call context has `record`, the invoker gives it the outcome of each call (`InvokeOutcome`: the operation, `ok`, `denied` or `error`, the error code and the validated input). A recorder that throws changes nothing. The activity log of a service account uses it. It refuses an operation of a service that is off with `service_disabled` (see [Services](../identity/README.md#services)). The caller kinds are `human`, `agent` and `service`. The invoker makes no check of the resource that a call names: the handler checks the membership of the caller (see [identity](../identity/README.md#where-an-agent-can-act)). An operation with `itemGrant` is open to an agent or a service account without its scopes: the invoker then gives the handler `grantOnly`, and the drive counts only the grants on single items.

## Secrets at rest

Some modules store a secret that the Worker must read back: a key, a token or a signing secret. Each of
them uses `sealSecret(env, slot, plaintext)` for the write and `openSecret(env, slot, stored)` for the
read. The Worker secret `ENCRYPTION_KEY` supplies the key. The module holds no state of its own.

- `sealSecret` returns `<base64url IV>.<base64url ciphertext and tag>`.
- Without `ENCRYPTION_KEY`, or with one of fewer than 32 characters, `sealSecret` throws `unavailable` with
  a message that names `ENCRYPTION_KEY`. The Worker stores no secret as plaintext. An operation that saves a
  secret thus fails until the operator sets the key.
- `sealOptionalSecret` returns null for null, without the key. A change that removes a secret needs no key.
- `requireEncryptionKey` throws the same `unavailable`. A request calls it to stop before a side effect, when
  it seals a value only later.
- The cipher is AES-256-GCM, with a random IV of 96 bits for each value.
- The AES key is HKDF-SHA-256 of `ENCRYPTION_KEY`, with the salt `asterra/encryption-key` and the info
  `asterra secret at rest, AES-256-GCM`. Each isolate derives it one time, at the first use.
- The slot is `{ purpose, row }`. `purpose` is a stable name of the column, such as `ai_settings.api_token`.
  `row` is the primary key of the row as text. A table with one row uses `"1"`.
- The additional data of AES-GCM is the JSON array `[purpose, row]`. A sealed value that moves to a
  different column or to a different row does not open.
- `openSecret` never returns a stored value as it is. A value that is not sealed does not open.
- `openSecret` does not throw for a value that does not open (no key, a different key, a different slot, or
  a changed value). It returns `{ ok: false, reason }` and writes one error line with the purpose and the
  row. The line never has the value or the key. The caller then acts as if the secret is not set.
- A read never writes. A change that does not name a secret keeps the stored column as it is.

| Purpose | Row | Module |
| --- | --- | --- |
| `chat_push_settings.private_key` | `1` | [`chat`](../chat/README.md#web-push-settings) |
| `chat_incoming_webhooks.signing_secret` | The webhook id | [`chat`](../chat/README.md#data-inventory) |
| `ai_settings.api_token` | `1` | [`ai`](../ai/README.md) |
| `meet_settings.app_secret`, `meet_settings.turn_key_token` | `1` | [`meet`](../meet/README.md#set-up) |
| `webhook_endpoints.secret` (also for `previous_secret`), `webhook_endpoints.auth_key`, `webhook_endpoints.header_value` | The endpoint id | [`webhooks`](../webhooks/README.md#secrets-at-rest) |
| `principals.totp_secret` (also for `totp_pending_secret`) | The principal id | [`identity`](../identity/README.md) |

A column pair with one purpose (`secret` and `previous_secret`, `totp_pending_secret` and `totp_secret`) lets
SQL move a sealed value from one column to the other in the same row.

Not sealed: hashes, user content, the keys of a push subscription (`PrincipalDO.chat_push_devices`: the
public key and the auth secret of the device, which only encrypt a message for that device), the lock value
of a directory reset (`setup_lock.token`, which lasts 10 minutes), and the old tables `webhooks` and
`chat_webhooks`, which the Worker does not write. You cannot change `ENCRYPTION_KEY` and keep the stored
secrets. See the
[operator instructions](../../../../docs/self-hosting.md#encryption-of-stored-secrets).

# `drive` module

> Status: **started**. The first end-to-end layer exists: folders, files with versions, docs and
> sheets as items, the trash, stars, search, access for people and agents with roles, shared
> drives with members, moves between drives, uploads in parts up to 1 GiB, streamed downloads, the
> type of a file from its first bytes, small pictures for pictures and videos, the grants of
> rooms of Chat, the requests of agents to share an item with an agent, and the general access of an item
> and of a shared drive (the organization, or each person with the link). Keep
> this README current as the module grows. It is the module's contract.

| | |
| --- | --- |
| **Purpose** | Drive backend: spaces (My Drive and shared drives), item tree, uploads/downloads, versions, trash, permissions and inheritance, link sharing, shared-with-me fan-out, previews, search, access checks for native items. |
| **Owns** | `DriveSpaceDO` (items, versions, permissions, the grants of rooms of Chat, uploads in parts, trash, FTS, outbox, idempotency keys, the `user_state` of the owner: stars and the shared-with-me index, the members of a shared drive, and the state of the moves between drives); file bytes and small pictures in R2 `blobs`; the index of the shared drives in D1 (`shared_drives`, `shared_drive_members`); the requests of agents to share an item with an agent in D1 (`drive_share_requests`). |
| **Depends on** | `platform`, `identity`, `webhooks`, `collab` (the content of a doc or a sheet, for a copy), `api` (the call of a request on `/blob/` and `/dl/`). |
| **Operations** | `drive.get_about`, `drive.list_items`, `drive.get_item`, `drive.create_folder`, `drive.upload_file`, `drive.upload_version`, `drive.download_file`, `drive.set_preview`, `drive.create_upload`, `drive.upload_part`, `drive.get_upload`, `drive.complete_upload`, `drive.abort_upload`, `drive.list_versions`, `drive.restore_version`, `drive.rename_item`, `drive.move_items`, `drive.copy_item`, `drive.star_items`, `drive.trash_items`, `drive.restore_items`, `drive.delete_items`, `drive.empty_trash`, `drive.list_permissions`, `drive.share_item`, `drive.request_share`, `drive.list_share_requests`, `drive.approve_share_request`, `drive.deny_share_request`, `drive.unshare_item`, `drive.set_general_access`, `drive.resolve_links`, `drive.create_shared_drive`, `drive.list_shared_drives`, `drive.get_shared_drive`, `drive.update_shared_drive`, `drive.add_shared_drive_members`, `drive.remove_shared_drive_member`, `drive.set_shared_drive_access`, `drive.delete_shared_drive`, `drive.move_to_drive`, `drive.create_webhook_subscription`, `drive.list_webhook_subscriptions`, `drive.delete_webhook_subscription` |
| **Transfers** | `PUT /blob/drive/{space_id}/uploads/{upload_id}/parts/{part_number}` (the raw bytes of `drive.upload_part`) and `GET /dl/drive/{space_id}/{item_id}` (the stream of `drive.download_file`). See [Uploads in parts](#uploads-in-parts) and [Downloads](#downloads). |
| **Data inventory** | See [Data inventory](#data-inventory). Backups: `DRIVE_BACKUP_TABLES` in `space.ts` ([archive](../archive/README.md)). |

Public surface: `index.ts` only. Other domains must not import files from this folder directly.

## What exists

| File | What |
| --- | --- |
| `space.ts` | `DriveSpaceDO`: schema, access checks, the item tree, versions, the trash, grants, search, the user state of the owner, the members of a shared drive, the writes to the index in D1, the moves between drives, and the outbox alarm |
| `access.ts` | What the handlers of `drive`, `docs` and `sheets` share: the drive of a call (`openSpace`), the output form of an item, the audit line, idempotency keys, and the read and write of doc and sheet content |
| `shared-index.ts` | The reads of the index of the shared drives in D1: the list of drives, and the check that an id is a live shared drive |
| `handlers.ts` | The operation handlers. They run in the Worker. They find the drive of the call, move bytes to and from R2, and call the `DriveSpaceDO` |
| `upload.ts` | The steps of an upload in parts in the Worker: the R2 multipart upload, each part, the completion with the SHA-256 and the type of the file |
| `transfer.ts` | The two paths outside the registry: the raw part of an upload (`/blob/drive/…`) and the stream of a download (`/dl/drive/…`) |
| `preview.ts` | `drive.set_preview`: the checks of a small picture, and its bytes in R2 |
| `public.ts` | The door for a reader without a sign-in: the check of a public item, and the headers of each public answer. The routes are in [`docs`](../docs/README.md#a-public-doc) and [`sheets`](../sheets/README.md#a-public-sheet) |
| `rooms.ts` | What Chat asks of Drive: the facts of the files of a new message, and the bytes of a file for a member of a room |
| `share-request-handlers.ts` | `drive.share_item` and the requests of agents to share an item with an agent or a service account: the handlers in the Worker |
| `share-requests.ts` | The reads and the writes of the table `drive_share_requests` in D1, and `liveShareRequestIds` for the [notifications](../notifications/README.md) feed |

## Drives

A drive (a space) is one `DriveSpaceDO`. Its space id names the object and the owner part of its R2
keys.

| Kind | Space id | Owner |
| --- | --- | --- |
| My Drive | The id of the principal (`prn_…`) | That person or agent |
| Shared drive | Its own id (`drv_…`) | The drive. Its members have roles. See [Shared drives](#shared-drives) |

- The object knows its kind from the prefix of its space id.
- Each person and each agent has one drive. The owner of a drive owns each item in it, also an
  item that an editor created in a shared folder. The bytes count for the owner.
- Each operation that can use an item of somebody else takes an optional `space_id`. Without it,
  the operation uses the own drive of the caller. Each item in the output has its `space_id`.
- The handler asks the directory for the principal of a `space_id` that is not the caller. An id
  that is no principal gets `not_found`, so a caller cannot make drive objects for random ids.
- For a `drv_…` id, the handler asks the index of the shared drives. An id without a live row gets
  `not_found`, also for an owner or an admin.
- `drive.move_items`, `drive.trash_items`, `drive.restore_items`, `drive.delete_items`,
  `drive.empty_trash` and `drive.share_item` take `space_id` for a shared drive. In a personal
  drive, only its owner can call them.
- The `starred`, `recent` and `shared` views of `drive.list_items` are for the own drive. The
  `search` and `trash` views also take the `space_id` of a shared drive.

## Items

- Kinds: `folder`, `file`, `doc` and `sheet`. A `doc` and a `sheet` are items here, and their
  content is in a `DocumentDO` of the [`collab`](../collab/README.md) module.
- Ids are `itm_…`. Two items in one folder can have the same name. A name has at most 255
  characters, and no control characters, slashes or backslashes.
- A drive has at most 30 levels of folders. A folder at the last level can hold files, docs and
  sheets, and no folder. A move checks the levels of each folder in the moved item.
- A folder cannot move into itself or into a folder under it. `drive.move_items` moves each item
  or no item.
- The folder view has folders first, then names in the order of their NFC lowercase form. The
  `modified` order has the newest change first. Each list uses keyset pages (`next_cursor`).

## Files and versions

- `drive.upload_file` and `drive.upload_version` take base64 in JSON, at most 10 MiB
  (`DRIVE_LIMITS.fileBytes`). One answer of `drive.download_file` has the same limit. A larger file
  uploads in parts (see [Uploads in parts](#uploads-in-parts)), and downloads in ranges or as a stream
  (see [Downloads](#downloads)).
- The server finds the type of each version from its first 4 KiB (`detected_type`): PNG, JPEG, GIF,
  WebP, AVIF, HEIC, MP4, QuickTime, WebM, Matroska, PDF, ZIP, gzip, the common audio types, and UTF-8
  text. HTML and SVG are text. A JPEG needs only its first marker, because a camera puts its EXIF data
  before the frame header. An ISO media file with an unknown brand gets no type. The type that the client gave stays in `mime_type`. A version from
  before this field has null. A copy keeps the type. A move between drives keeps it.
- Each version of a file is one R2 object: `drive/<space id>/<item id>/<version id>`. R2 stores it
  as `application/octet-stream`. The MIME type that the client gave is in the version row.
- `drive.upload_version` adds a version and makes it the current version. A file keeps 50
  versions. An upload over that deletes the oldest version and, through the outbox, its bytes. It
  never deletes the version that was current before the upload.
- `drive.restore_version` makes an older version the current version. It deletes no version.
- The handler checks the access before it writes to R2. When the drive then refuses the item, or
  answers that the idempotency key was used, the handler deletes the object of that attempt.
  After an error the drive can still have committed, so the object stays.
- `drive.copy_item` of a doc also copies the images that its content uses
  ([`docs`](../docs/README.md#images)). A second call with the same idempotency key copies only the
  images that the copy does not hold yet. A copy with many images needs 3 calls for each image, so
  it can stop at the subrequest limit of one invocation. Use an idempotency key, and call again.
- `drive.copy_item` copies the current version of a file to a new R2 object, or the content of a
  doc or a sheet to a new `DocumentDO`. The copy is in the own drive of the caller, or in the shared
  drive `target_space_id`, where the caller needs the editor role.

## Uploads in parts

A file of up to 1 GiB (`DRIVE_LIMITS.uploadBytes`) uploads in parts of 8 MiB
(`DRIVE_LIMITS.uploadPartBytes`). The last part has the bytes that are left. R2 needs parts of the same
size, of 5 MiB or more, and the base64 of 8 MiB fits in one JSON call.

1. `drive.create_upload` checks that the caller can create an item in the folder, then starts an R2
   multipart upload to the key of the new version. The `DriveSpaceDO` stores the upload (`uploads`), with
   the ids of the item and the version.
2. The client sends each part, in any order, with `drive.upload_part` (base64) or with
   `PUT /blob/drive/{space_id}/uploads/{upload_id}/parts/{part_number}` (the raw bytes, with
   `Content-Length`). The drive checks the number and the exact size before R2 gets a byte. It stores the
   etag of each part (`upload_parts`), because the R2 binding cannot list the parts.
3. A part that fails goes again: the new bytes replace that part. `drive.get_upload` returns
   `parts_received`, so a client sends only the parts that are not there.
4. `drive.complete_upload` checks each part, checks the folder again, and joins the parts in R2. The
   Worker then reads the object one time as a stream for its SHA-256, and reads its first bytes for its
   type. When `drive.create_upload` had `sha256`, a different hash removes the upload and its object,
   with `conflict`. The drive makes the file in one transaction with the end of the upload.

- An upload belongs to the principal that started it. Each other principal gets `not_found`, also an
  editor of the folder and the owner of the drive.
- Each step of an open upload checks again that its principal can create an item in the folder: a part,
  `drive.get_upload`, a retry of `drive.create_upload` with its key, and the completion. A principal that
  lost its role in the drive or in the folder sends no more parts.
- The raw path and `drive.upload_part` are one capability: the raw path runs through the invoker with the
  callers, the scopes and the audit of `drive.upload_part` (`drive.write`). With the session cookie, the
  request must come from this origin.
- A principal has at most 20 open uploads in one drive (`DRIVE_LIMITS.openUploads`).
- An upload goes away 24 hours after its start (`DRIVE_LIMITS.uploadTtlMs`). The alarm of the drive
  removes the rows, stops the R2 multipart upload, and deletes the key of the version through the outbox.
  A done upload stays until then, so a second `drive.complete_upload` returns the same file.
- `drive.abort_upload` stops an open upload of the caller in the same way. A done upload keeps its file.
- When the folder is in the trash at the completion, the call gets `invalid` before R2 joins the parts.
  The parts stay, and a later call can complete the upload. When the drive refuses the file after R2
  joined the parts, the upload goes away with its object.
- R2 also stops an R2 multipart upload after 7 days without a completion.
- An upload makes a new file only. `drive.upload_version` stays at 10 MiB.

## Downloads

- `drive.download_file` returns at most 10 MiB in one answer. A larger file gets `payload_too_large`
  without `length`. `offset` and `length` give one range of bytes. `variant: preview` gives the small
  picture of the version.
- `GET /dl/drive/{space_id}/{item_id}` (`?version_id=`, `?variant=preview`) streams the bytes. It runs
  through the invoker with the callers, the scopes and the `itemGrant` mark of `drive.download_file`
  (`drive.read`), and each request makes the access check of the drive. The credential is a bearer token
  or the session cookie.
  No address works without one: there is no signed address. With the session cookie, a request that
  `Sec-Fetch-Site` shows from a different site gets `forbidden`.
- `HEAD` gives the length. One range (`bytes=a-b`, `a-`, `-n`) gives `206`, and a range after the end
  gives `416`. `If-Range` with a different version gives all the bytes.
- Each answer has `X-Content-Type-Options: nosniff`, the policy
  `default-src 'none'; sandbox; frame-ancestors 'none'`, `Cache-Control: private, no-store`,
  `Cross-Origin-Resource-Policy: same-origin`, `Referrer-Policy: no-referrer`, and the version as its
  `ETag`.
- The answer is an attachment (`application/octet-stream`), unless the server found a PNG, JPEG, GIF or
  WebP picture or an MP4 or WebM video in the first bytes. Such a file shows inline with that type. SVG,
  HTML, XML, PDF and text are always attachments. A small picture is always inline.
- Each download has a log line (`drive download`) with the principal, the credential, the drive, the item
  and the version. It is a read, so it has no audit line.

## Previews

- `drive.set_preview` stores a small picture of a picture or a video file. The browser of the uploader
  makes it, because a Worker cannot decode a picture or a video.
- The server checks it: a PNG, JPEG or WebP picture from its bytes, at most 640 pixels on each side
  (`DRIVE_LIMITS.previewSide`) and 256 KiB (`DRIVE_LIMITS.previewBytes`). The first bytes of the file
  must show a picture or a video. For a picture whose size the server can read in its first 64 KiB, the
  small picture must have the same shape (1 pixel or 2 %). The server keeps the size of the picture.
- The server cannot check that the small picture shows the file. It proves only that the small picture
  is a small picture with no script.
- The bytes are in R2 at the key of the version with `.thumb-` and a random id. Each call writes a new
  key, so two calls at the same time cannot mix the bytes of one with the facts of the other. The version
  owns the bytes: a delete of the version deletes them through the outbox. A second call replaces them,
  and the outbox deletes the bytes before them. The editor role is needed.
- Known limit: a move between drives and a copy do not keep the small picture.

## Files in rooms of Chat

A message of [Chat](../chat/README.md#files-in-messages) can hold files of the own drive of its author.

- `fileForRoom` gives Chat the facts of a file for a new message: the caller must be the owner of the
  drive, and the file must be outside the trash and not in a move.
- A room of Chat gets a grant on a file while a message of the room holds the file (`room_grants`). The
  room writes it through its outbox (`setRoomGrant`), with the current state, so a second call changes
  nothing. A room id never goes into `permissions`: a room has no drive, so it gets no `share` row.
- A member of the room downloads through Chat. The room checks the member and the message, then
  `roomFile` checks the grant of the room and that the file is outside the trash. A member of the room has
  no access to the file through the Drive operations.
- The owner sees the rooms in `drive.list_permissions` (`room_grants`). A file with a room grant has
  `shared: true`.
- A permanent delete removes the grants of the item. A move between drives removes them in the source:
  the messages name the source drive, so their files give `not_found`.

### The folders of Chat

`drive.upload_file` and `drive.create_upload` take `room_id`. The file then goes into the folder
Chat/<room name> of the own drive of the caller (`chatFolder`), and the server makes the folders when
they are not there. The web app sets it for each file of a message, and an agent can set it too.

- The room gives the name of the folder (`folderName` of the `ChatRoomDO`): the name of the room, or the
  name of the other member of a direct message. A slash, a backslash and a control character become a
  hyphen, and an empty name, `.` or `..` becomes "Room". A principal that is not a member of the room gets
  `not_found`, also for a public room, and no folder comes.
- The name of the folder is the name of a room, and the answer tells which rooms the principal is in. So
  `room_id` needs the `chat.read` scope too, apart from `drive.write`.
- `room_id` goes with neither `parent_id` nor `space_id`: the folders of Chat are in the own drive only.
- The drive keeps the folder of each room id (`chat_folders`), and the folder of "Chat" itself (`meta`,
  key `chat_root_id`). So two rooms with one name have two folders.
- A room with a new name renames its folder at the next upload, unless the person renamed the folder.
  The drive keeps the name that it gave the folder (`named`) to see that. Known limit: an upload that read
  the room before a rename can give the folder the old name again. The next upload gives the new name.
- A folder that the person moved stays in use where it is now.
- A folder in the trash, and a deleted folder, get a new folder. So does the folder of "Chat" itself.
- While the folder of a room, or the folder of "Chat", moves to a different drive (`drive.move_to_drive`),
  an upload for the room gets `conflict`. When the move stops, the folder stays in this drive and in use.
  When the move completes, the folder is in the other drive, and the next upload makes a new folder here.
- The folder of a room is one level under "Chat". When "Chat" is at the last level of folders (30), a new
  "Chat" comes at the root.
- The drive finds "Chat" by its id (`chat_root_id`), not by its name. A folder "Chat" that the person
  made is not that folder. After a restore of a "Chat" from the trash, the two folders stay in use: each
  for the rooms whose folders it holds.
- The folders come before the checks of the upload. When the upload then fails (the limit of open
  uploads, a bad body), the empty folder stays, and the next upload uses it.
- The audit line of the upload covers the folders that it made or renamed. The folders send the drive
  events (`drive.item.created`, `drive.item.updated`) and change the version of the drive.
- A file of a message from before these folders stays where it is.

## The trash

- `drive.trash_items` sets `trashed_at` on the item. Each item under a folder in the trash gets
  that folder as its `trash_root`. An item is visible when `trash_root` is null.
- The trash view shows the items that the owner put there, not the items under them.
- `drive.restore_items` brings an item back to its folder. When that folder is in the trash or
  does not exist, the item goes to the root of the drive.
- An item that the owner put in the trash before its folder stays in the trash when the folder
  comes back.
- An item in the trash refuses each change. The owner can still read it.
- A call with a folder and an item in it handles the folder first. Thus the result does not
  depend on the order of the ids: the item goes to the trash with its folder, and comes back
  with it.
- `drive.delete_items` deletes only an item that the owner put in the trash, with all that it
  holds. `drive.empty_trash` deletes each such item. `dry_run` returns the count without a change.

## Access

| Role | Can |
| --- | --- |
| `owner` | All operations. Only the owner shares, moves, trashes and deletes |
| `editor` | Read, copy, rename, change the content, upload a version, and add items to a folder |
| `commenter` | What a viewer can. Also read and write the [comments](../comments/README.md) of a doc or a sheet |
| `viewer` | Read, download and copy |

This table is for a personal drive. A shared drive has no `owner`. Its roles are in
[Shared drives](#shared-drives).

The roles that a grant can give are in one constant, `GENERAL_ROLES` of the contracts. The role `commenter` never lets a
principal change content, a name, a version or a file.

- The owner of a drive is the owner of each item in it. Each other principal gets the highest
  role from the grants on the item and on each folder above it (`permissions` table).
- The `DriveSpaceDO` makes the access check in the same step as the read or the change. The grants
  are in its database, so the check and the action cannot disagree.
- An item without access is `not_found`. An action over the role is `forbidden`.
- An item in the trash is `not_found` for each principal that is not its owner.
- A principal with access through a folder sees the path from that folder down. The `parent_id`
  of the shared folder itself is null in the output, and the grants above it do not show.
- `drive.unshare_item`: the owner removes each grant. A principal removes its own grant.
- The scopes of the credential apply first: `drive.read`, `drive.comment`, `drive.write` and `drive.share`.
  An agent token can hold all four. A copy needs `drive.read` and `drive.write`. An agent without the drive scopes
  can still use an item that a person shared with it: see [A grant for a single item](#a-grant-for-a-single-item).
- Known limit: a call for a doc or a sheet checks the role in the drive, then reads or writes the
  content in the `DocumentDO`. A grant that the owner removes between the two steps does not stop
  that one call. For a read or a copy, the caller gets only what the role allowed at the time of
  the check. For a write, one change of a former editor can still arrive.

### General access

While Drive is off ([Services](../identity/README.md#services)), a public document gives `404`.

The general access of an item opens it for more than the principals with a grant (`drive.set_general_access`).
The table `general_access` has one row for each item with such a setting.

| Audience | Who can open the item |
| --- | --- |
| `restricted` (no row) | The owner or the members of the drive, and each principal with a grant |
| `organization` | Also each person of the organization, with the role `viewer`, `commenter` or `editor` |
| `public` | Also each person with the link, without a sign-in, to read only |

- The `access()` check counts the rows with the grants, in the same step. The highest role applies.
- The setting of a folder applies to all that the folder holds. A setting of an item cannot close what a
  folder above it opens.
- **`organization` is for people first.** `open_to_agents` gives each agent the same access, and
  `open_to_service_accounts` gives it to each service account, as for a public room of Chat. The two are false when a
  call does not set them. Without them, such an account needs its own grant or its own membership.
- **A person decides what an agent reaches.** An agent or a service account that sets one of the two to true gets
  `forbidden`, also in its own drive. It asks with `drive.request_share`.
- The two settings do not replace the policy of the account. A membership or a grant decides a call of one account
  without its scopes. An access for each agent has no such decision, so it needs `drive.read` in the credential of the
  caller. Chat has the same rule for a public room.
- **Each open role has a scope** (`GENERAL_ROLE_SCOPES`): `editor` has `drive.write`, `commenter` has `drive.comment`, and
  `viewer` has `drive.read`. The caller gets the highest role that is not over the open role and whose scope the
  credential holds (`openAccess`). Thus a credential with `drive.write` and without `drive.comment` gets `viewer` from an open role `commenter`.
- **`public` is for a doc or a sheet.** Its role is always `viewer`. Each other kind, and each other role,
  get `invalid`. Each principal of the organization can also read a public item, also an agent.
- **A person makes an item public.** An agent or a service account gets `forbidden`, also in its own drive.
  It can set `organization` and `restricted` where it can share.
- **Only a person changes a public item.** A new text or a new name is on the internet at once. So each change of
  the content, the name or the images by an agent or a service account gets `forbidden`, also with the `editor` role.
- Only the owner of the item, or a manager of the shared drive, changes the setting. Nobody opens an item in the
  trash through its general access. Such an item can only close (`restricted`).
- A public item that comes back from the trash stays public only when the caller can make it public. After a
  restore by an editor or an agent, it is `restricted`. The webhooks get `drive.item.unshared`, and the restore
  writes an audit line for it.
- An item with a general access has `shared: true`. It does not go into the shared view of a person: the
  person opens it with its link.
- `drive.list_permissions` returns `general_access`: the setting of the item, then of each folder above it
  that the caller can see. `drive_everyone_role`, `drive_open_to_agents` and `drive_open_to_service_accounts` have
  the access of [everyone in the shared drive](#everyone-in-the-organization).
- A move in the drive keeps the setting. A move to a different drive keeps `organization`, as it keeps the grants.
  It keeps `public` only when the person of the move is the owner or a manager of the target. Else the
  target writes a log line (`a move closed a public item`). A copy has no
  setting. A permanent delete removes the row.
- A change writes an audit line. The webhooks get `drive.item.unshared` for `restricted`, and `drive.item.shared` for
  each other setting, also a narrower one.

#### Links

`drive.resolve_links` tells a caller what it can see of the items that links name: at most 50 in one call.
The web app uses it for the links in the messages of Chat.

- The answer has the item, the name of its shared drive, and `audience`: the widest audience of the item, of
  the folders above it and of the drive.
- `drive_name` is null for a caller without a role in the drive, for example with a grant for one item only.
- An item that the caller cannot read, and an item that does not exist, give the same answer: `item` is null.

#### The public routes

A reader without a sign-in is not a principal, so the public reads are routes and not operations, as the call
routes of [Meet](../meet/README.md) are. A principal reads the same item with `docs.get` or `sheets.get`.

- `openPublicItem` (`public.ts`) is the only door. It checks the form of the two ids, asks the index for the
  drive, and then asks the drive object (`publicItem`). The object checks the setting of the item itself.
- One answer, `not_found` with the same message, covers an item that does not exist, a private item, an item
  in the trash and an item of a different kind.
- The answer names no person, no folder and no drive.
- `PUBLIC_HEADERS`: `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow`,
  `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. So the access ends at once after a
  change to `restricted`.
- One network address (a /64 for IPv6) can make 600 reads of one drive in a minute, and all addresses together 6,000
  (`DRIVE_LIMITS.publicReadsPerVisitor` and `publicReadsPerDrive`). Each image of a doc is one read. The next read
  gets `rate_limited`. A wrong link does not count. The drive object counts in memory, and stores no address.
- Each read writes a log line (`public read`, or `public read limited`) with the drive, the item and the kind, and without the address.
- Known limit: a person who has the content of a public item keeps what the browser showed.

### Shared with me, and stars

- A grant is in the drive of the item. The outbox then tells the drive of the grantee, which keeps
  a pointer in `shared_with_me`. A removed grant and a deleted item remove the pointer.
- The pointers are a hint. For the `shared` and the `starred` views, the handler asks the drive of
  each item again, and that drive checks the access. A stale pointer gives no item.
- The handler does not ask the drive of a deleted principal (`directory.delete_principal`). That
  drive stays in storage, but nobody can open it, so its items leave the lists.
- `sharedItemsOfPrincipal` reads the `shared` pointers of a principal with the same rules, for the access
  view of a member (`directory.get_member_access`). It acts as that principal, so each
  drive checks the access of the principal, not of the person who asks. It checks no access of the caller:
  the identity handler does that first.
- An agent or a service account gets these views as a person does. No list on its account names its
  drives ([identity](../identity/README.md#where-an-agent-can-act)).
- A star is in the own drive of the principal that set it (`stars`), also for an item of somebody
  else. Nobody else sees it. A star can go away after the access ended.
- A page of the `shared` or `starred` view can have fewer items than `limit`, because a pointer
  can give no item. `next_cursor` is still correct.

### A grant for an agent

`drive.share_item` gives a grant to a person, an agent or a service account. These rules apply when the
grant is for an agent or a service account (`share-request-handlers.ts`).

- **An agent does not share with an agent.** The caller is an agent or a service account, and the grant
  is for a different agent or service account (`agentToAgent`). Then the call gets `forbidden`, and the
  drive writes no grant. The agent asks with `drive.request_share`: see
  [A request of an agent to share an item](#a-request-of-an-agent-to-share-an-item). An agent shares with
  a person as before. A grant from before this rule stays.
- **The grant is for the item only.** The grant gives the role on the item, and on all that a folder
  holds. It changes no scope of the account. `directory.write` has no part in it. The result has
  `permission` only.
- **The account uses the item without the drive scopes.** The role of the grant is enough for the marked
  item operations: see [A grant for a single item](#a-grant-for-a-single-item).
- **Each person who can share decides.** The owner of the item, or a manager of its shared drive, can
  give an agent access to the item in this way. The manager of the agent does not take part. The rules
  of who can share an item, and of who decides a request, stay the same.
- **The order.** The handler finds the drive first (`openSpace`), and then the principal. An unknown
  principal gets `not_found`. Then comes the rule for an agent. Then the drive writes the grant.
- **A lower role, and a remove.** The owner changes a grant from editor to commenter or viewer, or removes it with
  `drive.unshare_item`. The account of the agent does not change in the two cases. The access through
  the grant follows the new role, or stops.

### A grant for a single item

An agent or a service account can use an item that a person shared with it, also when its credential
does not hold `drive.read` or `drive.write`. The grant on the item is the decision of a person.

- **The marked operations.** These operations have `itemGrant: true` in the contracts:
  - Drive: `drive.get_item`, `drive.list_items`, `drive.download_file` (also the raw
    `GET /dl/drive/…`), `drive.list_versions`, `drive.upload_version`, `drive.rename_item` and
    `drive.restore_version`.
  - Docs: `docs.get`, `docs.get_image`, `docs.list_editors`, `docs.update` and `docs.edit`.
  - Sheets: `sheets.get`, `sheets.update_cells`, `sheets.format_cells`, `sheets.add_tab`,
    `sheets.rename_tab`, `sheets.move_tab`, `sheets.duplicate_tab`, `sheets.delete_tab` and
    `sheets.list_editors`.
  - Versions: `versions.list`, `versions.restore`, `versions.create` and `versions.update`.
  - Comments: each `comments.*` operation.
- **The invoker.** An agent or a service account can call a marked operation without its scopes
  (`callableWithItemGrant`). The handler then gets `grantOnly: true` in the call context. A person always
  needs the scopes. An operation without the mark always needs its scopes.
- **MCP.** `canCall` lists a marked tool for an agent or a service account without its scopes.
- **With the memberships and the shares.** A call of an agent that names the drive of a different principal
  or a shared drive is decided by the membership or the share first (`resourceDecidedScopes` of
  [contracts](../../../../packages/contracts/README.md), [identity](../identity/README.md#access-of-an-agent)).
  Such a call gets no `grantOnly`: the drive counts each grant and each membership, as for a person.
  `grantOnly` applies only to a marked call that no membership or share decides, for example a call without
  `space_id`.
- **The drive object.** `spaceCall` gives `grantOnly` to the drive object (`SpaceCall.grantOnly`). In such
  a call:
  - The caller is not the owner of a drive (`isOwner`), also not of its own drive.
  - The caller has no member role in a shared drive (`callerRole`).
  - `access()` counts only the grants with `permissions.resource = 1`.
- **What the call reaches.** The call reaches only the items that a person shared with the account, and
  all that a shared folder holds. The role of that grant applies. The call does not reach the own drive of
  the account or its shared drives.
- **The views.** The views of a drive refuse: the root list, search, the trash, and the `shared`,
  `starred` and `recent` views. The folder view of a shared folder works. `toItems` does not read the
  stars of the own drive.
- **No new items.** `drive.create_folder`, `drive.upload_file`, the uploads in parts and `drive.copy_item`
  have no mark. So an editor grant on a folder adds no item in such a call.
- **A grant from before.** The column `resource` has the default 0, so each grant from before the column
  has 0. A grant that did not work for an agent without the drive scopes does not start to work:
  `narrowAgentAccess` keeps such a grant of an agent only as far as its account drive scopes reach. It does
  not change a grant with `resource = 1`. A caller that holds the drive scopes uses each grant, as before.
- **A new grant.** Each `share` writes `resource = 1`: a direct share and an approval. The upsert also sets
  it on a grant that exists. So a person shares the item again to make an old grant work in such a call.
- **A move.** A move to a different drive keeps `resource` with each grant. A staged item from an older
  Worker has no `resource`, so its grant gets 0.
- **Rollback.** An older Worker does not read the column. Its inserts name their columns, and the column
  has a default. Under an older Worker, an agent again needs the drive scopes to use a shared item.

### A request of an agent to share an item

An agent or a service account asks a person before it shares an item with a different agent or service
account. The account that gets the grant reads the item, and all that a folder holds. So a person who
manages that account must agree. The directory has the requests, as it has the
[requests of the rooms of Chat](../chat/README.md#a-request-of-an-agent-to-add-an-agent). A request is
about the access of an account, and its list goes across drives. The drive object still decides the
grant.

- **The request.** `drive.request_share` takes `space_id`, `item_id`, `principal_id` and `role`. Only an
  agent or a service account calls it, with `drive.share` in its credential. The caller must be able to
  share the item, as for `drive.share_item`, and the item must not be in the trash (`checkShare`).
- **The order of the refusals.** The drive checks the item first. So a caller that cannot share the item
  gets the same answer for each principal id. Then the handler checks the account.
- **The account.** The account of the request is a different agent or service account that is not
  archived. A request for a person, or for the caller itself, gets `invalid`: the caller uses
  `drive.share_item` for them.
- **One request.** An item has one request for one account (`drive_share_requests` in D1). A second call
  for the same item and account returns that request with `created: false`. The request keeps the role
  of the first call. An item has at most 20 requests that wait for an answer
  (`DRIVE_LIMITS.shareRequestsPerItem`). One agent has at most 100 requests across all items
  (`DRIVE_LIMITS.shareRequestsPerAgent`), so it cannot fill the activity list of a person. The next one
  gets `conflict`. A new request first removes the requests of the item and of the agent for an account
  that is archived or deleted: nobody can decide them, so they must not use a place.
- **The name of the item.** `item_name` is the name of the item at the time of the request. A later
  rename does not change it.
- **The lists.** `drive.list_share_requests` returns the requests that wait, the newest first, at most
  200. `principal_id` keeps the requests for one account.
  - The sponsor of an agent gets the requests for that agent.
  - An owner or an admin gets the requests for each agent and each service account.
  - Only an owner or an admin gets the requests for a service account.
  - An agent or a service account gets the requests that it made.
  - A request for an account that is archived or deleted is in no list.
- **Who decides.** `drive.approve_share_request` and `drive.deny_share_request` accept people only, with
  `drive.share` in the credential. The caller must manage the account (`canManageAgent`): its sponsor, an
  owner or an admin. Only an owner or an admin manages a service account. Each other caller gets
  `not_found`.
- **One answer.** The delete of the request is the decision. An approval and a denial each delete the
  request first, and only the call that deletes it continues. A different answer at the same time gets
  `not_found`. So a denied account never gets the grant.
- **An approval.** After the delete, the drive writes the grant with the role of the request. The drive
  writes it as the agent that asked, so the checks of a share by that agent apply. The agent that asked
  must not be archived or deleted, its policy must still hold `drive.share`, and it must still be able
  to share the item. If not, the call gets `conflict`, and the request is gone. For example, the item is
  in the trash. Each such `conflict` writes an audit line with `result: "error"`, so the log keeps the
  person who removed the request.
- **The access of the account.** The grant is for the item only, as for `drive.share_item`. The approval
  changes no scope of the account, and `directory.write` has no part in it. The result has `request` and
  `permission` only. The account uses the item with the role of the request, also without the drive scopes
  ([A grant for a single item](#a-grant-for-a-single-item)).
- **A failed write.** The drive can fail after the delete. Then the request is gone, and an audit line with
  `result: "error"` and `code: "internal"` keeps the person who removed it. The request does not come
  back: the drive can have written the grant before the error, and a denial could not remove that grant.
  The call gets `conflict`, so the web app removes the row of the request. The account checks with
  `drive.get_item`, because its grant opens the item. Else the agent asks again.
- **A denial.** `drive.deny_share_request` deletes the request. The account gets no grant.
- **The notification.** One person gets an item of the kind `share_request` in `notifications.list`, with the
  source `drive` and `needs_decision: true`, and in `chat.list_activity` (`deciderOf` of `identity`). A
  credential sees it in `notifications.list` only with `drive.read`. For an agent, that person is its sponsor. For a service account, that
  person is its sponsor when the sponsor is an owner or an admin. If the account has no such person, the
  owner of the organization gets the item.
- **The fields of the item.** `room_id` is empty and `room_name` is null: the item is not about a room.
  `request_id` (`message_id` in `chat.list_activity`) has the id of the request, for the two answers. `actor` has the agent that asked,
  `subject` has the account, and `item` has the drive, the item, the name of the item and the role. An
  agent chose the name of the item and the name of each account, so the item has `untrusted: true`.
- **The end of the item.** The feed keeps the item only while the request waits and the
  person can still decide it (`liveShareRequestIds`). So the item goes away when the account is archived
  or deleted, or when its sponsor changes. An approval and a denial delete the item. Each call of
  `drive.request_share` sends the item again, to the person who decides now.
- **A service account.** A grant for a service account goes into its activity log, from
  `drive.share_item` and from `drive.approve_share_request`.
- **Audit.** `drive.request_share` and `drive.approve_share_request` write an audit line with the target
  `<item id>:<account id>:<role>`. `drive.deny_share_request` writes the target `<item id>:<account id>`.
  A second call of `drive.request_share` for the same request writes no line.

### Docs with an open socket

A doc or a sheet with an open socket ([`collab`](../collab/README.md#the-socket-of-a-doc)) must know about a change of access at
once. The table `live_documents` has a row for each such doc.

- The object of the doc calls `liveAccess` when a socket opens, and then at least each 60 seconds while it has work. The answer has the
  role of each caller, by the rules of `checkItem`. The call also makes or renews the row. A row ends after 25 hours: a client of the doc can continue for 24 hours.
- Each operation that changes an access marks the rows of the item, of the items in a folder, or of the full drive.
  It does this in its transaction. These are: a move, the trash, a restore from the trash, a share, the end of a
  share, the general access, the members, and the access of everyone.
- Before the operation answers, the drive tells each marked doc (`accessChanged`). The doc then calls `liveAccess`.
  Thus the next step of a removed editor changes nothing.
- When a doc does not answer, the alarm tries again, as for the outbox. The doc also finds the change with its own
  check.
- The message has no content, so a second message is safe and the order of the messages does not matter.

## Shared drives

A shared drive is a drive that its members own together. The drive owns each item, and the bytes
count for the drive. No principal is the owner of an item.

| Role | Can |
| --- | --- |
| `manager` | All that an editor can. Also: delete each comment, add and remove members, change roles, rename the drive, share an item with a principal, remove each grant, delete permanently, empty the trash, and move items out of the drive |
| `editor` | Read, copy, add items, rename, change the content, upload and restore versions, move items in the drive, put items in the trash and restore them |
| `commenter` | What a viewer can. Also read and write the [comments](../comments/README.md) of a doc or a sheet |
| `viewer` | Read, download and copy |

- Only an owner or an admin of the organization creates a shared drive
  (`drive.create_shared_drive`). The creator is a member only when `members` names the creator.
- An agent can be an `editor`, a `commenter` or a `viewer`. A manager is a person. A
  [service account](../identity/README.md#service-accounts) is an agent here, so it is never a manager.
- The role of a principal for an item is the highest of its member role and its grants on the item
  and on each folder above it. Thus a manager can share one item with a principal that is not a
  member, and can make a viewer of the drive an editor of one item.
- The `members` table of the `DriveSpaceDO` is the only source of the member role. The object reads
  it in the same step as the read or the change.
- A principal that is not a member and has no grant gets `not_found` for the drive and its items.
- A principal with only a grant has the access of a grant in a personal drive: the item and what it
  holds, and no list of the root, no search and no trash.
- `drive.list_permissions` returns the id of the drive as `owner_id`, and the grants. The members
  are not in that list: `drive.get_shared_drive` returns them.

### Everyone in the organization

A manager, an owner or an admin opens a shared drive to each person of the organization
(`drive.set_shared_drive_access`). `everyone_role` is `viewer`, `commenter`, `editor` or null.

- The role of a person in the drive is the higher of the member role and `everyone_role` (`callerRole`). So a
  member with a higher role keeps it, and a person who joins the organization later gets the access too.
- `open_to_agents` and `open_to_service_accounts` give the same role to each agent and each service account that has
  the Drive scopes, with the limit of [the general access](#general-access). The two are false when a call does not set them, and a drive for its members only
  refuses them (`invalid`). Without them, such an account must be a member.
- The access view of a member (`directory.get_member_access`) has the memberships only. It does not list a drive or an
  item that is open to the kind of the account.
- A backup restore gives a drive and its items the general access of the snapshot, with the two settings. Only a public
  link that somebody closed after the snapshot stays closed.
- A principal with the role sees the drive in `drive.list_shared_drives`, with the root list, the search and the
  trash that the role allows. `everyone_role` never gives the manager role.
- The operation accepts people only, as the member operations do. It writes an audit line, and sends
  `drive.members.changed` to the webhooks.
- The object keeps the setting in the `drive` row of `meta` (`everyone`). The columns `everyone_role`,
  `open_to_agents` and `open_to_service_accounts` of `shared_drives` in D1 are the copy for the lists.
- A webhook event goes to the members and not to each account that the drive is open to.

### The trash of a shared drive

- A member with the `editor` or the `manager` role puts an item in the trash, sees it there
  (`view: "trash"`, `drive.get_item`) and restores it.
- Only a manager deletes an item permanently and empties the trash.
- For a viewer, and for a principal with only a grant, an item in the trash is `not_found`.

### Members

- The member operations accept people only (`callers: ["human"]`). Thus an agent cannot give itself
  access, and cannot change the members.
- A manager, an owner or an admin adds members, changes roles, removes members and renames the
  drive. `drive.add_shared_drive_members` makes each change or no change.
- A member can remove itself.
- A drive always keeps one manager. A change that removes or demotes the last manager gets
  `invalid`, also for an owner or an admin. An owner or an admin can always add a manager.
- A drive has at most 100 members. A member that the directory deleted does not count.
- `drive.create_shared_drive` checks the members in the Worker, before it makes the id and the
  object of the drive. Thus a refused call leaves no object.
- The owners and the admins of the organization see each shared drive
  (`drive.list_shared_drives` with `all`), and can read its members. They get access to the items
  only as members, as for a team mailbox. Each change of the members writes an audit line, also
  when an admin adds themselves.
- Only an owner or an admin deletes a shared drive, and only when it holds no item, also in its
  trash. The members go, and the index gets `deleted_at`. No operation opens the drive after that.
- Known limit: the rows of a deleted principal (`directory.delete_principal`) stay in the `members`
  table and in the index. That principal cannot authenticate, so it has no access. The member lists
  and the member count leave it out. The count of managers and the limit of 100 members also leave
  it out. When each manager of a drive is deleted, an owner or an admin adds a new manager.
- Known limit: an agent cannot leave a shared drive, because an agent cannot call the member
  operations. A manager removes it.

### An agent as a member

The role alone decides what an agent or a service account can do in the drive, as for a person, and a grant
decides for an item ([`identity`](../identity/README.md#access-of-an-agent)). The agent uses the drive at
once, with each of its tokens, and nothing changes on its account.

- **Who.** Each manager of the drive adds an agent, as a viewer, a commenter or an editor. An agent is never a manager.
  Nobody needs to manage the agent.
- **The account scopes.** The drive decides a call of an agent where each drive is a shared drive or the
  drive of a different principal. The invoker does not check the drive scopes of the account for such a
  call. The account scopes still decide the own drive of the agent and its list of the items that others
  shared with it. They also decide `drive.star_items`, because the stars of the agent are in its own
  drive, and `drive.unshare_item` when the agent removes its own share.
- **The order of the refusals.** `drive.add_shared_drive_members` asks the drive first if the caller can
  change its members (`checkSetMembers`). Then it reads the directory and checks the list. So a caller
  without access to the drive gets `not_found` for each list.
- **A remove.** `drive.remove_shared_drive_member` ends the access at the next call. A grant for one item
  stays until `drive.unshare_item` removes it.
- **Drives from before.** Before migration `0033`, a call of an agent in a drive needed the drive scope on
  its account too. Each drive narrows its agents one time, before its first call after the deploy
  (`narrowAgentAccess`, in `blockConcurrencyWhile` of the constructor). It reads the account scopes of each
  agent member and each agent grantee from the directory:
  - An agent without `drive.read` loses its role and each grant, because each role reads. The drive queues
    an `unshare` for each grant, so the list of the agent follows.
  - An agent without `drive.write` becomes a viewer, as a member and in each grant. The drive queues a
    `share` with the new role for each grant.
  - The key `agent_access_narrowed` of `meta` records the step. A new drive writes it at its first
    migration, so the step never narrows a role from after the deploy. A failed read of the directory
    throws, and the drive serves no call until the step succeeds.
  - For an agent without `drive.read` on its account, `drive.list_shared_drives` asks each drive of its
    page (`sharedDriveRolesOf`). So a drive that did not narrow never shows in the list.
    `directory.get_member_access` asks each shared drive of an agent without one of `OPEN_ROLE_SCOPES`
    (`confirmedSharedDrivesOf`).

### The index in D1

`drive.list_shared_drives` reads two tables in D1. It wakes no object.

| Table | Holds |
| --- | --- |
| `shared_drives` | The id, the name, the name key for the order, the creator, the time of creation and `deleted_at` |
| `shared_drive_members` | The drive, the principal and the role |

- The index is a copy. The `DriveSpaceDO` of a shared drive is the only writer of its rows and the
  only source of access. `openSpace` also reads the index: an id without a live row gets `not_found`.
- After a change, the object records which rows are behind (`index_outbox`: `drive`, or
  `member:<principal id>`). It writes their current state to D1 in one batch before it answers.
- A write that fails does not fail the change. The alarm tries again (1 minute, doubled, at most
  1 hour). A write holds the state at the time of the write, so it is safe to repeat.
- The list counts the members from `shared_drive_members`. The index has no member count.
- While each row waits for its next attempt, the object sets no alarm before that attempt.
- A retry of `drive.create_shared_drive` with the same idempotency key makes each waiting row due
  and writes it. Thus a retry repairs the index of a drive whose first write failed.
- Until the first write of a new drive succeeds, no operation can open the drive.
- A row is written only while the directory has its principal: the creator for the drive, the
  member for a member. A fresh start of the directory drops the two tables and makes them again.
  The drives from before stay in their objects, and no operation opens them.

### Moves between drives

`drive.move_to_drive` moves items, with all that they hold, from one drive to a different drive.

Rules:

- Source: the owner of a personal drive, or a manager of a shared drive.
- Target: the own drive of the caller, or a shared drive where the caller is an editor or a manager.
  A move to the drive of a different person gets `invalid`: transfer of ownership is not built.
- A selected item in the trash gets `invalid`. An item in the trash under a selected folder moves
  with the folder, and stays in the trash of the target.
- One move has at most 1,000 items. Each item under a selected folder counts.
- The limit of 30 levels of folders applies in the target.
- `dry_run` makes each check and returns the totals and `kept_shares`. It changes nothing.

What moves, and what stays:

- The ids of the items and of the versions do not change. The content of a doc or a sheet is in its
  `DocumentDO`, which has the item id as its name, so the content does not move.
- Each version gets a new R2 object under the key of the target drive. The old object is deleted
  after the move.
- Each direct grant on a moved item stays (`kept_shares`). A grant for the owner of a personal
  target drive goes away, because an owner needs no grant.
- A grant on a folder above the moved items stays in the source. It gives no access to the moved
  items after the move.
- The target drive owns the items. Its members get access. The members of a source shared drive
  lose their access.

#### Steps

The source `DriveSpaceDO` runs the move. The `transfers` row of the move has the next step
(`state`) and the place in that step (`cursor`). Each step is safe to run again.

1. **Lock.** In one transaction, the source makes the checks, stores the `transfers` row and one
   `transfer_items` row for each item of the move. It sets an alarm.
2. **Stage** (`stage`). The source sends the items to the target in parts (`stageImport`): the
   rows, the versions and the grants. One part has at most 25 items and approximately 512 KiB,
   and at least one item. The target keeps each part in one row of its `imports` table, and a row
   has at most 2 MB. Its own tables do not change. The text for the search index is not in a
   part, because the text of one doc can have 100,000 characters.
3. **Copy** (`copy`). The source copies the bytes of each version to its key in the target (get,
   then put). A second copy to the same key changes nothing.
4. **Commit** (`commit`). The target makes the checks again and stores each staged item in one
   transaction (`commitImport`). The source sends the number of items of the move, and the target
   refuses a move with fewer staged items. The selected items get the `parent_id` of the move. The
   target puts a `share` row in its outbox for each grant. A row with `seq` -1 in `imports` records
   the commit, so a second call changes nothing.
5. **Refresh** (`refresh`). The source sends the current state of each doc and sheet to the target,
   with its text for the search index (`refreshImport`). Thus a write that arrived during the move
   is not lost. Between the commit and this step, the search of the target finds a moved doc by
   its name only.
6. **Finish** (`finish`). In one transaction, the source deletes the rows of the items, stores a
   `moved` row for each item, and deletes the `transfers` and `transfer_items` rows. It puts these
   rows in its outbox: a `blob` row for each old R2 object, and a `moved` row for each principal
   with a grant in the moved items. When the source is a personal drive, it also gives the stars of
   its owner the new drive.

- The target shows no item of the move before the commit, and each item after it. The target can
  refuse the commit: the caller lost the role, the folder is gone or in the trash, or the folders
  are too deep. The source then stops the move. The items stay in the source and accept changes
  again.
- The target owns the deletes of its keys. When the target refuses the commit, it deletes the
  staged items, and puts a `blob` row in its own outbox for each copy. When the source stops a
  move, it puts a `cancel` row in its outbox, and the target then does the same (`cancelImport`).
  The target also does the same when it refuses a part in the stage step.
- The target keeps a key when one of its versions has that key, or when a different move staged
  the version of that key. Thus a late `cancel` cannot delete the bytes of an item that came to the
  target later. It deletes the copy of a version that the target does not have.
- Staged items that are older than 30 days are from a move that stopped. The target deletes them
  and the copies of their bytes, with the same rule, when it finishes a move and in its alarm.
- The call runs the steps and answers `done`. It answers `moving` when the steps are not complete
  after 20 seconds, after 400 calls to R2 and to the target, or after a step fails. One call has
  one budget for all its runs. The alarm of the source then continues the move, also after the
  object stops. The web app polls `drive.get_about` and sees the change.
- A step that fails is tried again (1 minute, doubled, at most 1 hour). Before the commit, the
  source stops a move after 8 failures of one step, and the items stay in the source. After the
  commit, the source tries the move until it is complete.
- A second call with the same input, during the move, joins that move and starts no new one. After
  the move, such a call gets `not_found`, with the new drive in the message.
- One audit line records each move that starts: the actor, the source, the target and the item
  ids. The source `DriveSpaceDO` writes the line when it takes the lock. Thus a move that the alarm
  completes has its line, also when the call of the Worker stops. A call that joins a move writes
  no line. The line does not show that the move completed.

#### An item of a move

- From the lock to the finish, each item of the move refuses each change with `conflict`: "The
  item is moving to a different drive. Try again in a moment." This applies to a rename, new
  content, a new version, a move, the trash, a restore, a delete, a grant, a new item in a moving
  folder, and a second move. A folder that holds a moving item cannot go to the trash.
- A read of a moving item works in the source.
- A writer of a doc or a sheet can pass the role check before the lock, and write after it. The
  `DocumentDO` and the handler then tell the source about the change. After the commit, and after
  the move, the source sends such a change on to the target. Before the commit, the refresh step
  sends it.

#### After the move

- The source keeps a `moved` row for each item for 30 days: the item id and the target drive. A
  call for such an item in the source gets `not_found` with the message "The item moved to the
  drive <target space id>. Use that space_id." Only the owner and the members of the source get
  that message. The source deletes older rows when it finishes a move and in its alarm.
- An item that comes back to a drive deletes its `moved` row there.
- The `moved` notice goes to the own drive of each principal with a direct grant in the moved
  items, and to the person who moved items out of a shared drive. That drive gives its `stars` and
  `shared_with_me` rows for the moved items the new drive (`applyMoved`). A second delivery
  changes nothing. The `share` rows of the target make the same pointers, so the order of the two
  does not matter.
- An item can move again while the `moved` notice of its first move waits in the outbox of the
  source. Thus the source does not send the target of the move. Before it sends the notice, it asks
  the target where each item is now (`movedOn`), and follows the `moved` rows from drive to drive.
  It stops at a drive that holds the item or has no row for it.
- The notice has the path of each item: each drive that the item went to after the source, in
  order. `applyMoved` moves the rows along the path, one drive at a time, in one transaction. Thus
  the rows at the source and at each middle drive go to the last drive of the path. The notice of
  a middle drive can fail 8 times, and its outbox then drops it. The notice of an earlier drive
  repairs the rows at that middle drive.
- The path of an item that is in the source again ends at the source. The rows at a middle drive
  come back to the source. The rows at the source do not change.
- After the delivery, the source asks again. For an item that left the last drive of its path in
  that time, it sends a notice from that drive with the new path. Thus a notice of a later move
  that arrived first cannot leave a pointer at a drive that the item left.
- The delivery of one notice asks at most 10 drives (`MOVED_HOPS`). The first search and each
  later look use the same count. When no ask is left, the notice sends the path to the last drive
  that it knows, and does not ask again. That drive is the best record of the place of the item,
  and the notice of that drive moves the rows on.
- The key of an R2 object has the drive in it, so an item that comes back to a drive gets its old
  keys again. A `blob` row for such a key can still wait in the outbox of that drive. Each `blob`
  row of a drive has a key of that drive. The target deletes its rows for the keys of the items
  when it stages them, and waits for a delete of such a key that is in progress.

#### Known limits

- A principal that had access only as a member of the source shared drive keeps its stars on the
  old drive. Those stars give no item. The stars of the person who moved the items are correct.
- A star is correct after the outbox of the source ran. The `items` of the answer can show
  `starred: false` for an item that has a star.
- An open editor of a doc or a sheet must load the item again after a move, with the new
  `space_id`.
- When the alarm stops a move, no caller gets the reason. The reason is in the log
  (`drive move stopped`).
- The move of a file with many versions uses many calls to R2. One run copies at most 200
  versions. The alarm runs again immediately, so such a move answers `moving`.
- A version without bytes in R2 moves without bytes. The move logs it as an error.
- A `cancel` row that fails 8 times is dropped. The staged items and the copies of their bytes
  then stay in the target for 30 days. The target deletes them in its first alarm after that time.
  A drive with no later change has no alarm, and keeps them.
- The delivery of one `moved` notice asks at most 10 drives, and follows an item only while each
  drive has its `moved` row (30 days). After that, the pointers go to the last drive that the
  notice knows. The item is possibly not in that drive. The notice of that drive then moves the
  pointers on. If that notice arrived before, or its outbox dropped it, the pointers stay at a
  drive that the item left. Such a star gives no item.
- One item with many thousands of grants can make a staged row larger than 2 MB. Such a move fails
  in the stage step and stops after 8 attempts. The items stay in the source.

## Search

- `view: "search"` finds items of the own drive, or of a shared drive, whose name or text has each word of `query`. A
  word also matches the start of a longer word.
- The FTS5 index has the name of each item, and the text of each doc and sheet (first 100,000
  characters). The text of a file is not in the index.
- Each word becomes a quoted FTS value, so FTS operators in the query have no effect.

## Outbox

Effects on other objects go through the `outbox` table and the alarm of the `DriveSpaceDO`:

| Kind | Effect | Safe to run two times |
| --- | --- | --- |
| `share` | The pointer in the drive of the grantee | Yes: an upsert |
| `unshare` | Removes that pointer | Yes |
| `blob` | Deletes one R2 object | Yes |
| `document` | Deletes the content of a doc or a sheet (`DocumentDO.destroy()`) | Yes |
| `moved` | Gives the stars and the shared pointers of a principal the drive that holds the moved items now (`applyMoved`) | Yes |
| `cancel` | Tells the target drive of a stopped move to delete the staged items and the copies of their bytes (`cancelImport`) | Yes |

- The alarm delivers the rows in order. A failed row stops the drain until its next attempt
  (1 minute, doubled, at most 1 hour). Thus a share and the removal of that share arrive in order.
- After 8 failed attempts, the row is dropped and logged as an error. A dropped `share` or
  `unshare` leaves a stale or missing pointer. A dropped `blob`, `document` or `cancel` leaves an
  orphan.
- One alarm takes 50 rows. When the object starts with outbox rows and no alarm, it sets one.
- Migration 3 of the object makes the `outbox` table again with the `moved` and the `cancel` kinds,
  because SQLite cannot change a CHECK. The rows stay.
- The new table has `AUTOINCREMENT`. A move deletes `blob` and `moved` rows that the alarm can
  have in delivery. Without `AUTOINCREMENT`, a new row can get the id of such a row, and the alarm
  then deletes the new row.
- The alarm does its work in this order: the messages to the docs with an open socket, the writes to the index in D1, the moves between drives,
  the uploads after their time, then the outbox.

## Idempotency

- `drive.create_folder`, `drive.upload_file`, `drive.create_upload`, `drive.copy_item`,
  `drive.create_shared_drive`, `docs.create` and `sheets.create` take `idempotency_key` (REST: also the
  `Idempotency-Key` header). The key of `drive.create_upload` is in the row of the upload, and returns
  the same upload while the upload exists.
- `drive.upload_part`, `drive.complete_upload` and `drive.abort_upload` are safe to repeat: a part
  replaces the same part, a second completion returns the same file, and a second stop answers false.
- The key of `drive.create_shared_drive` is in the own drive of the caller, with the id of the new
  shared drive. A second call gets that id, and the object of that id creates the drive one time.
- A retry of `drive.create_shared_drive` gets the first drive before the check of the members. Thus
  a retry works after the directory deleted a member of the first call.
- A second call with the same key and the same input returns the first item. The same key with a
  different input gets `conflict`. The key belongs to its caller: the stored key has the principal
  id in front. Keys stay 24 hours.
- The other changes are safe to repeat: a rename, a move, a star, a grant, the trash and a restore
  give the same state. A second `drive.move_to_drive` joins the move in progress, or finds that the
  items moved.

## Webhooks

A subscription sends a signed POST when an item or a shared drive changes.
Create an endpoint first. Then call `drive.create_webhook_subscription` with `drive.webhooks`.
The events are `drive.item.created`, `drive.item.updated`, `drive.item.moved`, `drive.item.trashed`, `drive.item.restored`, `drive.item.deleted`, `drive.item.shared`, `drive.item.unshared`, `drive.members.changed` and `drive.deleted`.
The POST has ids and a URI. It has no file content.
A star sends nothing. A doc or a sheet uses `drive.item.updated`.
The drive stores events only after the first subscription.
The Worker turns storage on after it stores that subscription.
The object reads the last subscription sequence before it checks the change.
It stores that sequence with the event, in the same transaction.
An event with no sequence goes to each active subscription.
A subscription that starts after that sequence does not get the event.
A shared drive event also stores the member ids from that moment.
Delivery uses that list. A job with no list sends nothing.
A permanent delete of a folder sends one `drive.item.deleted` for the folder.
The alarm sends the event to `soldock-webhooks`.
A move to another drive sends `drive.item.moved` from the source and `drive.item.created` from the target.
For a subscription that an agent created, each delivery also needs `drive.webhooks` on the agent ([identity](../identity/README.md#access-of-an-agent)).
See the [webhook module](../webhooks/README.md).

## Safety

- File bytes never run as active content on this origin. A download under `/dl/` is an attachment,
  except a picture or a video that the server found in the bytes, and each answer has a policy that
  blocks scripts, frames and plugins. See [Downloads](#downloads).
- Each change writes an audit line (`audit: true`), with the field `space` when the drive is not
  the own drive of the actor. A shared drive always has the field. A refused change is audited by the operation invoker.
- Drive holds content that principals of this organization put there. No operation brings in
  content from outside yet, so no output has `untrusted: true`. When mail attachments can go to
  Drive, such items must get the mark. `docs.copy_image` must then give the mark to the image that
  it makes from such a file.
- The activity item of a [request to share an item](#a-request-of-an-agent-to-share-an-item) is output of
  Chat, and it has `untrusted: true`: an agent chose the name of the item.
- The images of a doc are not items of Drive. A doc can hold an image from a web address, which
  has the mark ([`docs`](../docs/README.md#an-image-from-a-web-address)).

## Data inventory

| State | Where | Notes |
| --- | --- | --- |
| Items (the tree, names, sizes, the trash state, who made the last change) | `DriveSpaceDO` table `items` | One object for each principal, keyed by the principal id, and one for each shared drive, keyed by its `drv_…` id |
| Versions of files | `DriveSpaceDO` table `versions` | The R2 key, size, MIME type, SHA-256 and author of each version, the type from its first bytes (`detected_type`), and its small picture (`preview_json`: the type, the size and the pixels) |
| Grants of rooms of Chat | `DriveSpaceDO` table `room_grants` | The item, the room, the author of the message and the time. The room writes the rows through its outbox. A delete of the item and a move remove them |
| The folders of Chat | `DriveSpaceDO` table `chat_folders`, and `meta` key `chat_root_id` | The room id, the folder of the room, and the name that the drive gave the folder. The folder of "Chat" itself is in `meta`. A row of a folder that is gone gets a new folder at the next upload |
| Uploads in parts | `DriveSpaceDO` tables `uploads` and `upload_parts` | The principal, the R2 multipart upload, the ids of the item and the version, the folder, the name, the type, the size, the size of a part, the SHA-256 of the start, the state, the idempotency key, and the etag of each part. Removed 24 hours after the start |
| Parts of an upload that is not complete | R2 `blobs`, a multipart upload to the key of the version | Stopped by `drive.abort_upload`, by the alarm after 24 hours, or by R2 after 7 days |
| Small pictures of versions | R2 `blobs`, key `drive/<space id>/<item id>/<version id>.thumb-<id>` | One owner: the version, whose `preview_json` names the key |
| Grants | `DriveSpaceDO` table `permissions` | The principal, the role and who gave it. The column `resource` is 1 for a grant that a share or an approval wrote after the column, and 0 for a grant from before it. Only a grant with 1 opens the item in a call with `grantOnly` ([A grant for a single item](#a-grant-for-a-single-item)). A migration step of the object adds the column with the default 0. A move keeps it |
| General access of items | `DriveSpaceDO` table `general_access` | One row for each item that is open to the organization or public: the audience, the role, the two settings for agents and service accounts, who set it and the time. A delete of the item removes the row. A move takes it to the other drive, by the rule of [General access](#general-access) |
| Search index | `DriveSpaceDO` FTS5 table `items_fts` | Rebuildable from the items and the content of each doc and sheet |
| Stars of the owner | `DriveSpaceDO` table `stars` | Pointers to items of this drive and of other drives |
| Shared-with-me index of the owner | `DriveSpaceDO` table `shared_with_me` | Rebuildable from the grants of the other drives |
| The docs and the sheets with an open socket | `DriveSpaceDO` table `live_documents` | The item id, the last time that the doc asked, and the message that waits. Rebuildable: each doc with a socket makes its row again |
| Outbox | `DriveSpaceDO` table `outbox` | Rows are deleted after delivery or after the last retry |
| Webhook events | `DriveSpaceDO` table `webhook_outbox` | The event type, the item id, the time, the member ids and the subscription sequence. No file content. The alarm deletes a row after the queue accepts it |
| Idempotency keys | `DriveSpaceDO` table `idempotency` | Kept 24 hours, with the SHA-256 hash of the request |
| Change counter and space id | `DriveSpaceDO` table `meta` | |
| The one-time narrow of agents | `DriveSpaceDO` table `meta`, key `agent_access_narrowed` | Set when the drive narrowed its agent members and grants after migration `0033`, or at the first migration of a new drive. A restore keeps it |
| Name, creator, time of creation, `deleted_at` and the access of everyone (`everyone`) of a shared drive | `DriveSpaceDO` table `meta`, row `drive` | A personal drive has no such row |
| Members of a shared drive | `DriveSpaceDO` table `members` | The principal, the role, and who added it. The source of the access. The column `added_version` and the table `limit_drops` are from the time when an agent had resource limits. Nothing uses them now. They stay, so a Worker from before that change still works after a rollback |
| Rows of the D1 index that are behind | `DriveSpaceDO` table `index_outbox` | Rows are deleted after the write to D1 |
| Moves to a different drive that are not complete | `DriveSpaceDO` tables `transfers` and `transfer_items`, in the source drive | The target, the folder, the actor, the kind and the Drive scopes of the caller, the totals, the next step, and each item of the move. Deleted when the move is complete or stopped |
| Where a moved item went | `DriveSpaceDO` table `moved`, in the source drive | The item id, the target drive and the time. Kept 30 days |
| Items of a move that the target did not commit yet | `DriveSpaceDO` table `imports`, in the target drive | A copy of rows of the source, without the text for the search index. Deleted at the commit, at a refusal, when the source stops the move, or after 30 days. The record of a commit (`seq` -1) is kept 30 days |
| Index of the shared drives (a copy for the lists) | D1 `DIRECTORY`, tables `shared_drives` and `shared_drive_members` | Rebuildable from the objects. Migration `0012_shared_drives.sql`. Migration `0062_shared_drive_everyone_role.sql` adds `everyone_role`, `open_to_agents` and `open_to_service_accounts` |
| The requests of agents to share an item with an agent or a service account | D1 `DIRECTORY` table `drive_share_requests` | One row for each request that waits for a person: the id (`srq_…`), the drive (`space_id`), the item, the name of the item at the time of the request, the account that gets the grant (`principal_id`), the agent that asked (`requested_by`), the role, the person who got the activity item (`notified_id`, or null) and the time. One row for each item and account. An approval and a denial delete the row. Not rebuildable: no other store has a request. Migration `0032_drive_share_requests.sql` |
| File bytes | R2 `blobs`, key `drive/<space id>/<item id>/<version id>` | One owner for each object: the version in its key. An upload in parts writes the same key |

Blob reference counts: each object has exactly one owner, the version row with its key. A copy
makes a new object. A permanent delete and a version over the limit delete the object through the
outbox. A move between drives makes a new object for each version, and deletes the old object
through the outbox after the target has the version rows. An error after an R2 write and before the drive answers can leave an orphan, which blob GC
will collect.

A small picture has one owner too: the version whose key it extends, and whose `preview_json` names it. A
delete of the version, a version over the limit, a move, and a new small picture delete it through the
outbox. An upload in parts writes the key of its
version only at the completion. The key of an open upload that goes away is deleted through the outbox,
in case R2 joined the parts before the drive refused the file.

A directory reset gives each new account a new principal id, and thus a new, empty drive. The
drives of the old accounts stay in storage. No account can open them. The reset also drops the
index of the shared drives, so no account can open a shared drive from before. It also drops
`drive_share_requests` and makes it again, empty: the requests name the principals from before.

Backups: `DRIVE_BACKUP_TABLES` copies the items, versions, permissions, general access and the other tables of the drive. It skips the
outboxes, the idempotency table, transfers, uploads, `live_documents` and `limit_drops`. The backup copies the blobs under `drive/<space id>/`.
A restore of a drive bumps `version`, so the clients load the drive again ([archive](../archive/README.md)). A restore of a
shared drive (`asterra restore --shared-drive`) gives it the name, the members and the access of everyone of the snapshot. The items get the general access
of the snapshot too. An item comes back as public only when it is public at the time of the restore, so a restore does
not open an item that somebody closed after the snapshot. A rebuild takes the snapshot as it is. It writes the index
in D1 again for the members of the snapshot and the members from before, and keeps the index writes that waited. A
deleted shared drive refuses a restore: only a rebuild brings it back. Originals also come
with Takeout.

## Limits

| Limit | Value | Source |
| --- | --- | --- |
| One JSON call (`drive.upload_file`, `drive.upload_version`, one answer of `drive.download_file`) | 10 MiB | Memory: base64 JSON holds several copies, and an isolate has 128 MB |
| One file that uploads in parts | 1 GiB | `DRIVE_LIMITS.uploadBytes`. The completion reads the object one time for its SHA-256 |
| One part | 8 MiB | `DRIVE_LIMITS.uploadPartBytes`. R2 needs parts of the same size, of 5 MiB or more |
| Open uploads of one principal in one drive | 20 | `DRIVE_LIMITS.openUploads` |
| Life of an upload | 24 hours | `DRIVE_LIMITS.uploadTtlMs` |
| Small picture | 640 pixels on each side, 256 KiB | `DRIVE_LIMITS.previewSide`, `DRIVE_LIMITS.previewBytes` |
| Versions of one file | 50 | |
| Levels of folders | 30 | |
| Name | 255 characters | |
| Items in one call | 100 | |
| Page size | 100 (default 50) | |
| Search query | 500 characters, 20 words | |
| Members of one shared drive | 100 | `SHARED_DRIVE_LIMITS.members` |
| Requests to share one item that wait for an answer | 20 | `DRIVE_LIMITS.shareRequestsPerItem` |
| Requests to share that one agent has, across all items | 100 | `DRIVE_LIMITS.shareRequestsPerAgent` |
| Name of a shared drive | 100 characters, no control characters | |
| Items in one move between drives | 1,000 | `SHARED_DRIVE_LIMITS.moveItems` |
| One run of a move between drives | 20 seconds, 400 calls to R2 and to the target | The subrequest limit of one invocation. The alarm continues |
| Public reads of one drive in one minute | 600 from one address, 6,000 from all | `DRIVE_LIMITS.publicReadsPerVisitor`, `DRIVE_LIMITS.publicReadsPerDrive` |
| Record of where a moved item went | 30 days | |

## Not built yet

- Transfer of ownership: a move to the drive of a different person
- A contributor role and a content manager role in a shared drive
- A way for an agent to leave a shared drive
- Sharing with a named person outside the organization
- A public folder, a public file, and an end date for a public link
- A setting of the organization that turns off public links
- Sharing by editors
- A new version of a file in parts (`drive.upload_version` over 10 MiB)
- Small pictures that a move or a copy keeps
- Files of a shared drive in a message of Chat
- Storage quotas for each drive and for the organization
- Small pictures made on the server, and the text of files in the search index
- Search in the items that others shared, and search operators (`type:`, `owner:`, dates)
- A recent view with the items of other drives that the person opened
- Copy of a folder, and upload of a folder
- Live updates through `/ws/events`. The web app polls `drive.get_about` and compares `version`.
- Drive events for agents, mail attachments to and from Drive
- Blob GC, retention and legal hold

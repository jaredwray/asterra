# `meet` module

> Status: **started**. The first layer exists: a member creates a meeting link, a guest from outside asks to join and
> waits in a lobby, and the host admits, refuses and removes participants and ends the call. Browsers send and receive
> audio and video through the Cloudflare Realtime SFU. Asterra keeps the state of the meeting and decides who gets
> media. Each person selects a microphone and a camera, and the browser keeps the choice. A participant shares a
> screen, and a meeting has one screen share at one time. A calendar event can have a Meet link, and its invitation by mail has the link. A member starts a call in a
> chat room. A member of the organization sends in-call messages to a private chat room of the meeting. An admitted
> guest reads and sends plain text in that room, and the host can let only the host send. An owner or
> an admin sets up Meet in Admin › Meet. Keep this README current as the module grows. It is
> the module's contract.

| | |
| --- | --- |
| **Purpose** | Meet backend: `MeetingDO` (lobby, roster, admission, track registry), the broker of the Realtime SFU and TURN, the meeting of a calendar event, the call of a chat room, and the chat room of a meeting. Later: captions, recording and agent participants. |
| **Owns** | `MeetingDO`, one for each meeting. D1 table `meet_settings` (Admin › Meet). |
| **Depends on** | `platform`, `identity`. `ChatRoomDO.joinsCall` for the call of a room (an RPC, not an import). The Cloudflare Realtime SFU and TURN service, through `realtime.ts`. |
| **Operations** | `meet.get_settings`, `meet.update_settings`, `meet.test_connection`, `meet.create_meeting`, `meet.get_meeting`, `meet.end_meeting`, `meet.update_meeting`, `meet.list_participants`, `meet.admit_participant`, `meet.deny_participant`, `meet.remove_participant` |
| **Data inventory** | `MeetingDO` tables `meta`, `meeting`, `participants`, `tracks`, `pulls`, `removed_principals` and `pending_closes`. Schema 3 adds the origin `chat` and the columns `meeting.room_id` and `meeting.room_kind`. An object from before gets the two columns. Its CHECK of the origin stays as it was, because SQLite cannot change a CHECK: the object holds its one meeting already, and never writes a new meeting row. Schema 4 adds the column `meeting.chat_room_id`: the private chat room of the meeting (`chat.open_meeting_room`), or null. An object from before gets the column. Schema 5 adds the track kind `screen`: an object from before makes its table `tracks` again, with the new CHECK and the same rows. Schema 6 adds the columns `meeting.chat_send` (`everyone` or `host`, default `everyone`): who can send in-call messages, and `meeting.chat_send_rev`: the number of that rule, which grows with each change. An object from before gets the two columns with `everyone` and 0. The `meta` key `chat_send_push` holds the time and the tries of a push of the rule to the chat room that waits. No R2 object. D1 table `meet_settings` (migration `0044`): one row with the App ID, the App Secret, the TURN Key ID and the TURN key token from Admin › Meet. The two secrets are sealed with `ENCRYPTION_KEY`. A directory reset deletes the row. D1 migration 0043 changes `principals.agent_scopes` only. Backups: `MeetingDO` has no backup: it holds the live state of a call. `meet_settings` is in the backup of the directory ([archive](../archive/README.md)). |

Public surface: `index.ts` only. Other domains must not import files from this folder directly.

## What exists

| File | What |
| --- | --- |
| `meeting.ts` | `MeetingDO`: the tables of one meeting, the lobby and the admission, the socket, the alarm, and the broker of each SFU call of a participant |
| `realtime.ts` | The client of the Realtime SFU (Connection API) and of Realtime TURN. Only `MeetingDO` and the handlers call it |
| `settings.ts` | The Realtime values of Admin › Meet: the read, the fallback to the Worker secrets, the seal of the secrets and the write |
| `handlers.ts` | The operation handlers. They check nothing that the object checks: the object decides who is the host |
| `routes.ts` | The call routes of a browser (`/api/v1/meet/calls/{code}/…`) and the socket (`/ws/meet/{code}`) |

## Media: Cloudflare Realtime SFU

- Meet uses the Realtime SFU (the Connection API at `https://rtc.live.cloudflare.com/v1/apps/{app id}`) and Realtime
  TURN. It does not use RealtimeKit: RealtimeKit keeps its own meetings, participants and presets, and needs its SDK in
  the browser. Asterra keeps that state itself, and the browser uses only the WebRTC of the platform.
- The SFU has one App Secret for each app and no access control of its own: a session id and a track name are names,
  not credentials. So the browser never calls the SFU. Each SFU call of a participant goes through `MeetingDO`, which
  checks the admission first. The App Secret and the TURN key token stay in Worker secrets.
- One SFU session and one `RTCPeerConnection` for each participant. The browser sends its tracks (push) and receives
  the tracks of the others (pull) on the same connection.
- The object chooses each SFU track name (`<participant id>-<kind>-<epoch>-<random>`). The browser knows only the
  track ids of Asterra (`trk_…`). The object keeps the map in `tracks` and `pulls`.
- The SFU has no ICE restart. On a lost connection the browser starts a new media session: the object makes a new SFU
  session, the epoch of the participant goes up by one, and the tracks and pulls of the old epoch go.
- The SFU has no call that ends a session, and the old connection of a browser can stay open. So for a new media
  session the object closes each track and each pull of the old SFU session, as a teardown does.
- The SFU needs the changes of one session in order. The object runs the SFU calls of each participant on one chain
  in memory, and `awaiting_answer` refuses a new change while an SFU offer waits for the answer of the browser.
- `pending_closes` holds each track that the SFU must close: the SFU session, the mid and the participant of the
  session. The object writes these rows in the same synchronous block that deletes the rows of `tracks` and `pulls`.
  A row goes only when the SFU confirms the close. `close_track_error` (closed before) and `410` (the SFU has no
  such session) count as confirmed.
- A row of `pending_closes` has a kind. A `track` row is one mid to close. A `sweep` row is a read of the session.
  The kind has its own column, so no mid can look like a sweep.
- The mid of a push has 1 to 32 letters, digits, and the characters `_`, `.` and `-` (`MEET_MID_PATTERN`). The
  contract and the object each refuse a different mid, and the object refuses two tracks with the same mid.
- The object does not always know if the SFU made the tracks of a push or a pull. `RealtimeError.uncertain` marks
  these failures: no answer in 10 seconds, a body that stops before its end, an answer that is not JSON, and a 2xx
  answer with the wrong shape. A 2xx answer has the wrong shape when it has no SDP answer (push), no offer (pull),
  or no result for each track of the request.
- After an uncertain failure of a push, the object records a close of each mid of the request. After an uncertain
  failure of a pull, it records a read of the session (a `sweep` row): the object asks the SFU for the tracks of
  the session and closes each track that has no row. Each teardown and each new media session records the same
  read for the session that ends.
- A close counts as confirmed only for a mid that the answer of the SFU names.
- A new try does not close a mid that has a row in `tracks` or `pulls` again.
- A close that fails waits for the alarm. The first new try comes after 5 seconds, and each later try waits two
  times longer, at most 5 minutes.
- No time limit deletes a row of `pending_closes`. A participant that the host removed can still have media while
  its close has no confirmation. So the tries continue every 5 minutes while the meeting has data. The delete of
  the data of the meeting is the last limit.
- After 3 failed tries of a close, the object also reads the session from the SFU. The row goes when the SFU has no
  such session (`404` or `410`), or when the track is not open there.
- While a row is older than 1 hour, the object writes one error line each hour.
- TURN: each admitted participant gets a credential with a life of 12 hours when the deployment has a TURN key. URLs
  on port 53 are left out: browsers block them. Without a TURN key the browser gets only `stun:stun.cloudflare.com:3478`.

## Microphone and camera

- Each person selects a microphone and a camera on the device check before the join, and in **Settings** of the
  call. The browser keeps the choice for each person in `localStorage` (`asterra.meet.devices.<principal id>`, or
  `guest` for each guest of the browser). The data inventory of
  [`apps/web`](../../../web/README.md#data-inventory) has the key.
- The choice is not an operation and not a setting on the server. A device id names a device of one browser for this
  site only, so it has no meaning on a different computer or for an agent. An agent sends no media. The server never
  gets the choice.
- So the page knows the person, `CallInfo.viewer` has `id`: the principal id of the member of this browser. Only the
  member gets the id, and it is the id of that member.
- A browser can give a device a new id, for example when it did not keep the permission. The choice also keeps the
  name of the device. The page finds the device by its id, else by its name when exactly one device has that name.
  When the saved device is not connected, the page opens the default device, and the call continues.
- In the call, a new device goes on the same transceiver (`replaceTrack`), with no new SFU offer. So the track at the
  server and the pulls of the others stay. The mute state stays. A participant that joined with no microphone
  sends a new track when it selects one: the server then has a microphone for it, and it stays muted until the
  person unmutes.
- While the camera is off, a selection only changes the choice. **Turn on camera** then opens that camera.

## Screen share

- A track has a kind: `audio` (the microphone), `video` (the camera) or `screen` (the video of a shared screen,
  window or tab). A participant sends at most one track of each kind. The screen is a third track on the same
  connection, so the camera stays on while a participant presents.
- Each admitted participant can present, also a guest. The browser shows its own prompt for the screen, the
  window or the tab. Asterra never gets a list of the windows.
- A meeting has one `screen` track at one time. `publish` checks this after the SFU call, in the synchronous block
  that writes the row. So two participants that start at the same moment get one screen share.
- While a different participant presents, `take_over` of the request decides. With `take_over: true`, the object
  deletes the screen track of that participant and its pulls, and closes them on the SFU with `force`. Without it,
  the object does not keep the screen track of the request: it closes the track on the SFU, and the answer does not
  name it. The other tracks of the request stay. A page that connects again sends no `take_over`, so it does not
  stop a screen share that started while it had no connection.
- The page asks the person before it sends `take_over`: "Nadia presents now. When you present, the screen share of
  Nadia stops."
- The answer of `publish` has `version`: the version of the first call state that shows the new tracks. The page of
  a presenter reads its own entry in the roster. When a state of that version or a later one does not show its
  screen track, the server stopped the screen share: the page stops the capture and tells the person. An older
  state says nothing. Such a state can come on the socket before the answer, so the page also compares the answer
  with the newest roster that it has.
- A take over writes an info log line with the ids of the two participants.
- `unpublish` with the kind `screen` stops the screen share. The control of the browser ("Stop sharing") and the
  close of the shared window do the same: the page calls `unpublish`. A leave, a removal and the end of the meeting
  stop it with each other track of the participant.
- The page shows the shared screen in a large area with its whole picture, and the tiles of the participants in a
  strip. The presenter sees a note and a stop button, not the picture of its own screen.
- `meet.list_participants` has `screen` for each participant: true while the participant presents. An agent sends
  no media, so an agent cannot present.

## A meeting

- The code is 80 random bits in lowercase Crockford base32, in four groups of four (`k7qm-2x9d-ptw4-hs6n`). The link is
  `https://<host>/meet/<code>`. The code names the object. `mtg_…` is the id of the meeting for audit lines, so an
  audit line holds no link.
- The object writes nothing until `create`. Each person on the internet can name an object by a code, so each other
  method answers `not_found` for an object without the table `meeting`. The Worker refuses a code with a bad form
  before it wakes an object.
- The host is the principal that created the meeting. Only the host calls the operations of a meeting. A different
  member, an owner or an admin, and the sponsor of an agent get `forbidden`.
- Status: `open`, then `ended` (the host) or `cancelled` (the calendar). Both end states are final: each
  participant leaves, each socket closes with `4410`, the object closes each track on the SFU, and each later join
  gets `conflict`. After the delete of the data, 30 days after the end, a join gets `not_found`.
- The object ends an open meeting 90 days after its last activity, and deletes its data 30 days after the end.
  Activity is a decision of the host (admit, refuse, remove) or a new media session of an admitted participant. A
  join or a leave is not activity, so a person with the link cannot keep an idle meeting open.

## The meeting of a calendar event

- A meeting has an origin: `standalone` (`meet.create_meeting`) or `calendar` (the Meet link of an event). Only the
  outbox of a `CalendarDO` calls `ensureForEvent` and `cancelForEvent`. The calendar module has the rules of the
  link: [Calendar › The Meet link](../calendar/README.md#the-meet-link).
- `ensureForEvent` makes the meeting with the code of the event, the owner of the calendar as the host, and the
  event id. A second call changes the title and the name of the host of an open meeting. It never opens an ended
  or a cancelled meeting.
- `cancelForEvent` cancels an open meeting: each participant leaves with the reason `cancelled`. With no meeting,
  it writes a cancelled meeting, so a later `ensureForEvent` with that code cannot open a room.
- Both refuse with `conflict` when the meeting of the code has a different origin, event or host.
- Both tell the calendar what changed (`created`, `cancelled`). The calendar outbox then writes the audit line
  `meet.create_meeting` or `meet.cancel_meeting` with the meeting id, the actor of the calendar change, and the
  calendar when the actor is a delegate. The credential is `calendar_outbox`: the audit line of the calendar
  operation has the credential of the actor.
- A meeting of the origin `calendar` has no idle end: the event decides how long the link works.
  `meet.end_meeting` stops the call: each participant leaves with the reason `ended`, each socket closes, and the
  object closes each track on the SFU. The status stays `open`, so the link works for the next call.

## The call of a chat room

- A meeting of the origin `chat` is the call of a chat room. Only the outbox of a `ChatRoomDO` calls
  `ensureForRoom` and `cancelForRoom`. The chat module has the rules of the call:
  [Chat › The call of a room](../chat/README.md#the-call-of-a-room).
- `ensureForRoom` makes the meeting with the code of the call, the starter as the host, the room id and the kind of
  the room. A second call changes nothing. It never opens an ended or a cancelled meeting: the room starts a new call
  with a new code.
- `cancelForRoom` cancels an open meeting: each participant leaves with the reason `cancelled`. With no meeting, it
  writes a cancelled meeting, so a later `ensureForRoom` with that code cannot open it.
- Both refuse with `conflict` when the meeting of the code has a different origin or room. `ensureForRoom` also
  refuses a different host.
- **The door.** The call of a public room admits each member of the organization at once, as each other meeting
  does: each member of the organization can join a public room. The call of a private room, a direct message or a
  group direct message admits at once only the host and the members of the room. Each other member of the
  organization waits in the lobby, as a guest does. `join` asks `ChatRoomDO.joinsCall` at the time of the join, so a
  new member joins at once and a member that left waits. The room decides with its kind at that time, not with
  `meeting.room_kind`: when the owner makes a public room private during a call, a non-member waits in the lobby.
  A room that does not answer counts as "not a member": the person waits, and the host decides.
- **The end.** A call ends when nobody is in it: 5 minutes after its start when nobody joined, else 2 minutes after
  the last participant left the call. A guest that left the lobby was never in the call, so it does not count. The alarm ends it as the host does (`ended`), so the room can start a new call. The
  idle end of 90 days applies too.

## The chat of a meeting

- The page of a call has in-call messages. They are the messages of a normal private chat room, so they stay after
  the call and show in Chat. The chat module has the operation `chat.open_meeting_room`:
  [Chat › The room of a meeting](../chat/README.md#the-room-of-a-meeting).
- `chatRoom` decides who can use the chat: the host, and each member of the organization with an `admitted`
  participant row. A guest is not a principal, so a guest is never a member of the room. A guest uses the two guest
  routes of the call (below). A person in the lobby, a person who left
  and a person whom the host removed get `forbidden`. An unknown code gets `not_found`. An ended or a cancelled
  meeting gets `conflict`.
- The first call stores a new room id in `meeting.chat_room_id`, and the meeting keeps it. The body of `chatRoom`
  is synchronous, so two calls at the same time get one room id. A recurring link of a calendar event keeps its
  room. The room makes itself from the host and the admitted members at its first open. So when the chat room
  fails after the store, the next call makes the room with the same id.
- The call of a chat room (origin `chat`) stores nothing: `chatRoom` gives the room of the call. The meeting adds
  nobody to that room, because a new member reads its history.
- The call state of an admitted member has `chat.room_id` when the meeting has a room. The state of a guest never
  has it. The store of a new room id sends a new state to each participant, so each member page joins the room.

### The messages of a guest

- `guestChat` decides for each request of a guest from the participant token: the participant is a guest, its row
  is `admitted`, the meeting is open, and a member of the organization is in the call. Each other caller gets
  `forbidden`, as for the media routes. The call of a chat room (origin `chat`) gives no chat to a guest. The route
  trusts no room id, participant id, name or time of the browser.
- A guest has the messages only while a member is in the call (a row of the kind `member` with the state
  `admitted` and a token whose life did not end). The room is a private chat room, and a member can write in it from Chat at each time. A guest that
  stays after each member left gets `forbidden` at a read and at a send, gets no `chat` frame, and its call state
  has no `guest_chat`. The messages come back when a member joins again, without the messages from before that
  join.
- A guest reads only the messages from after its admission, and from after the join of the member that is in the
  call for the longest time. The grant holds `since`, the later of the two times. So a guest never reads a message
  from a time when no member was in the call. A guest that joins again gets a new admission, so it reads from the
  new time. The meeting gives the time and the
  room compares it with the times of its messages, so the two clocks decide for a message of the same moment.
- The first send of a guest when the meeting has no room stores a new room id, as `chatRoom` does. The chat module
  then makes the room with the host as owner, and the host and the admitted members as members.
- A message of a guest is plain text of at most 2,000 characters. It has no files, no mentions, no link previews,
  no reactions, no threads, no edits and no deletes. It is untrusted everywhere: in the room, in Chat, in search and
  in MCP. The guest view of a message holds the author kind and name, the text, a count of files and the times. It
  holds no principal id and no participant id of a different person.
- While a guest reads the room, the chat room tells the meeting after each change of a message (`chatChanged`). The
  meeting sends a `chat` frame to the socket of each admitted guest, and the page reads the changes. The meeting
  writes nothing for it. When the meeting has no admitted guest, or no member in the call, its answer stops these
  calls until a guest reads or sends again.

### Who can send

- `meet.update_meeting` sets `chat_send`: `everyone` (default) or `host`. Only the host calls it. `meet.create_meeting`
  takes the same value. The call of a chat room has no rule, so it gets `invalid`. An ended meeting gets `conflict`.
- The meeting owns the rule. A change stores the rule with a new number (`meeting.chat_send_rev`) in one step, so
  the rule applies to each guest at once. Then the meeting gives the rule and its number to the room
  (`ChatRoomDO.setMeetingSend`), which applies it to the members.
- The room keeps the rule with the highest number. So a push that comes late, a push that comes two times, and the
  rule of an older `chat.open_meeting_room` change nothing.
- A push that fails waits in `meta` (`chat_send_push`). The meeting sets its alarm before the push, so a stop of the
  object during the push loses nothing. The alarm sends the push again after 5 seconds, then after a longer time
  each try, to at most 5 minutes. Until then, the room has the rule from before. A call with the rule that the
  meeting has sends a push that waits at once.
- A room that is made later takes the rule of its create. The chat module then calls `syncChatSend`, and the meeting
  gives its rule again: the host can change the rule while the room is made. A push that finds a room id with no
  room also waits, for 6 tries at most, because the call of the chat module can fail.
- With `host`, only the host sends in the room: each other member, each guest and each incoming webhook of the room
  gets `forbidden`. A member can still change or delete its own messages from before, and add a reaction.
- The posting rules of the room (`chat.set_posting_rules`) apply to a guest too: a guest sends only in a room where
  each member can post. In a room with `owners_only` or `allowlist`, a send of a guest gets `forbidden`.
- The call state of the host has `chat_send`. The call state of an admitted guest has `guest_chat.can_send`.
- The call state of an admitted member has `chat.can_send` when the meeting has a room. It is false when the host
  lets only the host send and the member is not the host. A change of the rule sends a new state at once. The room
  gets the rule later, with a push, so the member page does not wait for `can_post` of the room. The call of a chat
  room has no `chat.can_send`, because the posting rules of its room apply.

## Participants

| State | When |
| --- | --- |
| `waiting` | A guest, or a member that the host removed before, asked to join |
| `admitted` | The host joined, a member of the organization joined, or the host admitted a participant |
| `denied` | The host refused the participant in the lobby |
| `left` | The participant left, was away too long (`absent`), its token ended (`expired`), or the meeting ended |
| `removed` | The host removed the participant, or the session of a member ended (`credential`) |

- `denied`, `left` and `removed` are final for the token. A new join makes a new row.
- A member is a person who is signed in in the browser (the session cookie). The host joins the call at once. A
  different member joins at once too, unless the host removed that member before: then the member waits.
- A member has one row: a new join closes the earlier row of the member, also in a different tab. That join also
  deletes each closed row of the member that ended more than 1 minute before. The token of a deleted row is
  unknown.
- One meeting accepts 10 join requests of one member in one minute. So a member has at most 11 rows. The limit is
  for each member: it cannot lock out a different member or the host.
- A guest is known only by the display name that it typed: 1 to 60 characters, with no control characters and no
  format characters (such as the characters that change the direction of text). The joiners U+200C and U+200D are
  permitted. The operations mark the name `untrusted: true`.
- The object checks the credential of each member every 5 minutes while the call has participants. After a check
  that failed, the next check waits 1 minute.
- A token stops 24 hours after the join. The first request with it after that time makes the participant leave
  (`expired`) and is refused. The alarm does the same for a participant that sends no request.
- A waiting participant without a socket for 60 seconds leaves the lobby. An admitted participant without a socket
  for 120 seconds leaves the call. A poll of the state counts as a sign of life.
- Limits (`MEET_LIMITS`): 16 admitted participants, 20 in the lobby, 30 join requests of guests in one minute, 10
  join requests of one member in one minute, 500 rows of guests for each meeting, and a token life of 24 hours.
- The limits of the lobby and of the rows of guests count guests only. The host and each member get a row, so a
  person with the link cannot lock them out. The row of a guest that the host never admitted goes 10 minutes after the guest left
  the lobby. The row of each other guest goes 24 hours after the guest left. The token of a deleted row is unknown.

## Admission and media

- `join` gives a participant token `mpt_…` (32 random bytes). The object keeps only its SHA-256. The browser keeps the
  token in `sessionStorage` and sends it in the header `x-asterra-meet-token`, never in `Authorization` and never in a
  URL. The socket gets it as the subprotocol `token.<token>`.
- Each media route needs the state `admitted` and an open meeting. A participant in the lobby gets `403`, and the
  object makes no SFU call for it. Its state has no roster: it sees no other participant.
- A pull needs a live track of a different admitted participant, from the current epoch of that participant.
- After each SFU call, the object reads the participant again. If the host removed it, or the meeting ended, while the
  call ran, the object closes what the call made and refuses.
- Remove, end, leave, a new join of a member and the alarm all run the same teardown. The rows go at once, and
  `pending_closes` gets the tracks and the pulls of the participant on its session, and the pulls of its tracks on
  the sessions of the others. Then the object closes them with `force`. So a removed participant stops at once, also
  when its page ignores the server. If the SFU does not confirm a close, the alarm tries again.
- The teardown revokes the TURN credential with one try.

## Routes of a browser

These are not operations: a guest is not a principal, and an agent sends no media. Each other capability is an
operation. Members and guests use the same routes.

| Route | Body and answer | Checks |
| --- | --- | --- |
| `GET /api/v1/meet/calls/{code}` | `CallInfo`: the title, the name of the host, the status, `media` and the viewer (`id`, name, host or not) | None. A session cookie names the viewer |
| `POST …/join` | `{ display_name? }` → `{ token, participant }` | A session cookie from this origin joins as a member. A guest needs a name. `409` after the end, `429` for a full lobby, too many join requests of guests, or too many join requests of this member, `503` when Meet is not set up |
| `GET …/state` | `CallState` | The token. A final state tells why |
| `POST …/leave` | `{}` | The token |
| `POST …/media/session` | `{ session, ice_servers }` | Admitted. A new SFU session and epoch |
| `POST …/media/publish` | `{ session, offer, tracks, take_over? }` → `{ answer, tracks, version }` | Admitted, the current epoch, one track of each kind (`audio`, `video`, `screen`), one `screen` track in the meeting |
| `POST …/media/unpublish` | `{ session, kinds }` | Admitted, the current epoch |
| `POST …/media/subscribe` | `{ session, track_ids }` → `{ offer, tracks, failed }` | Admitted, the current epoch, no offer waits |
| `POST …/media/answer` | `{ session, answer }` | Admitted, an offer waits |
| `POST …/media/state` | `{ audio_muted }` | Admitted |
| `GET …/chat/messages?changed_after=` | `{ messages, version, has_more, can_send }` | An admitted guest of an open meeting that is not the call of a chat room. At most 100 messages, from the admission on |
| `POST …/chat/messages` | `{ text, idempotency_key? }` → `{ message }` | The same as the read, and the rule `everyone`. `201`, or `200` for a retry with the same key and text, `409` for the same key with a different text, `429` for too many sends |
| `GET /ws/meet/{code}` | WebSocket | The token in the subprotocol. At most 2 sockets for each participant: a new one closes the oldest with `4002` |

A body can have at most 1 KiB, 4 KiB for `subscribe`, 16 KiB for `chat/messages`, and 129 KiB for `publish` and
`answer`, which carry an SDP text of at most 64 KiB. The chat module owns the two `chat/messages` routes
(`chat/meeting-guests.ts`), because the chat module already uses the meeting. A larger body gets `413` before the Worker parses it or wakes the object. `leave` and
`media/session` do not read a body.

The socket sends `hello`, then the whole `state` for this participant after each change, `chat` to an admitted guest
when the messages change, then `closed` with the reason, and closes with `4403` (refused, removed, credential) or `4410` (ended, left, absent). The client sends only
`ping`. While the socket is down, the page polls `state` every 3 seconds.

## Access

- While Meet is off ([Services](../identity/README.md#services)), the operations, the page of a meeting and a join give `service_disabled`.
  The setting does not end a call: a person who is in it stays. The operations `meet.deny_participant`,
  `meet.remove_participant` and `meet.end_meeting` stay available, so the host can end it.
- `meet.read` (get, list participants) and `meet.write` (create, end, update, admit, deny, remove). Both are in the ceiling
  of a person, of an agent and of a service account. They are not in `OWN_KEY_SCOPES`, and not in the resource scopes.
- D1 migration 0043 gives an account from before Meet `meet.read` when it holds `calendar.read`, and `meet.write`
  when it holds `calendar.write`. A second run changes nothing.
- An agent can host a meeting and run its lobby through MCP. It cannot send or receive media.
- Each change of an operation gets an `audit()` line with the meeting id, and the participant id for a decision.

## Set up

Meet is off until it has an SFU app. An owner or an admin saves the values in **Admin › Meet**
([Self-hosting › Meet](../../../../docs/self-hosting.md#meet) has the steps):

| Value | Pair | Worker secret (the fallback) |
| --- | --- | --- |
| App ID | SFU app, required | `REALTIME_APP_ID` |
| App Secret | SFU app, required | `REALTIME_APP_SECRET` |
| TURN Key ID | TURN key, optional | `REALTIME_TURN_KEY_ID` |
| TURN key API token | TURN key, optional | `REALTIME_TURN_KEY_TOKEN` |

- Each pair resolves as a whole: the saved pair when both of its values are there and the secret opens, else the
  pair of Worker secrets, else none. The two pairs resolve on their own. So a removal in Admin › Meet falls back to
  the Worker secrets when they are set. To stop Meet, remove both.
- `meet.update_settings` sets a pair as a whole: both values, or null for both. A new ID needs its secret in the same
  request. An ID is 32 hexadecimal characters, and the server keeps it in lower case.
- The answer of `meet.get_settings` has the saved IDs, whether each secret is set, and where each pair comes from
  (`sfu_source`, `turn_source`). It never has a secret or the value of a Worker secret.
- Each write of a secret seals it with `ENCRYPTION_KEY` (`sealSecret` of
  [`platform`](../platform/README.md#secrets-at-rest), purposes `meet_settings.app_secret` and
  `meet_settings.turn_key_token`). Without the key, a save of a secret fails with `unavailable`, and nothing
  changes. A change that names no secret needs no key.
  A sealed secret that does not open makes its saved pair unusable: the Worker secrets apply, and the row stays.
- A change of a secret writes its own audit line (`app_secret_set`, `turn_key_token_removed`), without the secret.
- Nothing caches the values. Each create, join and SFU call reads the one row, so a change applies at the next call.
  A failure of that read writes a log line and refuses with `unavailable` and "Meet could not read its settings. Try
  again.", never with "not set up". A close or a revoke tries again later. A join reads the row in the object, after
  the checks of the code, so a code that names no meeting costs no read of D1. A flush of closes reads it one time.
- `meet.test_connection` makes one SFU session, which carries no media and ends by itself, and one TURN credential for
  60 seconds, which it revokes at once. It writes the result in the audit.
- Only an owner or an admin calls the three operations, never an agent or a service account. They need
  `directory.read` or `directory.write`, not a `meet.*` scope: a token with `meet.write` cannot read or change the values.
- Without an SFU app, `meet.create_meeting`, a Meet link of Calendar and `join` give `unavailable`. The page of a link
  says that the organization did not set up Meet. The Meet page of an owner or an admin links to Admin › Meet.
- `REALTIME_API_BASE` changes the base URL of the Realtime API: only https or a loopback URL. Only a Worker variable
  sets it, never Admin › Meet, because a base URL in the settings could send the App Secret to a different host. The
  tests of pull requests set a stand-in there.

## Tests

- `test/meet-admin.test.ts` (workerd) proves Admin › Meet: the access of an owner, an admin, a member, an agent
  through REST and MCP, a service account and scoped tokens; no secret in an answer or an audit line; the seal; the
  pair rules; two changes at the same time; the fallback to the Worker secrets; a sealed secret that does not open;
  a `MeetingDO` that uses a new SFU app at its next call and refuses media after a removal; and the connection test.
  `test/setup.ts` saves the values of the stand-in in `meet_settings` before each test, and the test config has no
  `REALTIME_*` binding.
- `test/meet.test.ts` (workerd) replaces `fetch` with a stand-in of the Realtime API (`test/realtime-fake.ts`).
  Each stand-in has its own session ids, so a late call from the object of an earlier test is not counted. It
  proves the access of each operation for a person, an agent through MCP, a service account and a scoped token, that
  a participant in the lobby causes no SFU call, the exact tracks that a removal and an end close, the close of the
  old session at a new media session, the new try of a failed close from the alarm, also after two days, the end
  of the tries for a session that the SFU no longer has, the close after a push or a
  pull without an answer, the wait after a failed credential check, the limits of join requests of guests and of
  one member, the delete of the old rows of a member, the idle end that a join does not move, the
  stale epoch, the alarm (absence, token life, credential, deletion) and the scope migration. It also proves the
  screen share: the third track, `screen` in `meet.list_participants`, the refusal of a second screen share
  without `take_over`, the tracks and the pulls that a take over and a stop close, the `version` of the answer,
  two starts and two take overs at the same moment, a request with three kinds while a different participant
  presents, and a meeting of schema 4.
- `test/chat-meet.test.ts` (workerd) proves the call of a chat room: one call for two starts at the same time, the
  message and the meeting that the starter hosts, the title, the door of a private room and of a public room, the
  end of an empty call (nobody joined, and 2 minutes after the last participant left) and the next call, a new
  message for an open call whose message is deleted, a meeting that does not answer, the cancel at an archive and a
  delete, the delivery from the alarm after a failure, no new meeting after a cancel, the scopes, an agent
  through MCP, and the refusal without Meet. It also proves the chat of a meeting: one room for two opens at the
  same time, its name and its members, the room in the call state of a member and not of a guest, a member who
  joins later, a person outside the call, a person who left, an ended meeting, an unknown code, the call of a chat
  room, an agent host through MCP, the scope `meet.read`, the repair of a room that the first open did not make,
  the audit lines, and a meeting of schema 3. It also proves the messages of a guest: the store as untrusted plain
  text and the first room, the refusal of each person who is not an admitted guest, the messages from the admission
  on, no messages while no member is in the call, the rule of the host and its access, an incoming webhook and the
  posting rules of the room, a push of the rule that the alarm sends again, the newest rule when an older rule comes
  later, the limit of sends, a retry and the audit lines, the `chat` frame and the end of the calls to the meeting,
  and a meeting code that is not the code of the room. `test/meet.test.ts` proves a meeting of schema 5.
- `test/calendar-meet.test.ts` (workerd) proves the Meet link of a calendar event: one room for a retry, the
  scope and the secrets, the delegates, a series, the cancel at a remove and a delete, the delivery from the
  alarm after a failure, no new room after a cancel, the content of the invitation, and the end of a call that
  keeps the link.
- `e2e/tests/meetDevices.spec.ts` selects a camera and a microphone before the join, checks the devices that the
  connection sends, changes both in the call on the same connection while a guest still gets audio and video,
  selects a camera while the camera is off, and finds the choice again after a reload. A different member in the
  same browser has the default devices.
- `e2e/tests/meet.spec.ts` runs two browsers with synthetic media against a stand-in SFU (`e2e/support/fake-sfu.ts`):
  a headless Chromium that holds one real `RTCPeerConnection` for each SFU session and sends each received track on.
  It proves the gate, the broker and the client with real media. It does not prove the paths of Cloudflare. One
  test shares the screen of each browser: the large area on the other page, the confirmation and the take over,
  and the stop.
  `e2e/tests/calendarMeet.spec.ts` adds the link in the event dialog, reads it from the invitation in Sent, and
  lets a guest with no account join from it. A new time keeps the link, and the delete of the event ends the
  call. `e2e/tests/meetChat.spec.ts` sends in-call messages between two members, shows the dot of a new message,
  opens the same room in Chat, sends messages between a member and a guest, and turns off sending for each
  participant but the host.
- `e2e/tests/meetLive.spec.ts` proves the default path and the TURN relay against Cloudflare Realtime. No workflow
  runs it: a person starts the live run with their own Realtime values (`e2e/README.md`).

## Known limits

- A host who is not in the call leaves guests in the lobby until they are away too long.
- An ended link does not work again. The host makes a new meeting. The link of a calendar event works until the
  calendar cancels it.
- The room of a past calendar event stays open until the owner deletes the event or removes the link. A member
  of the organization can use its media with no host. A guest waits in the lobby.
- A member that the host removed from a call of a calendar meeting waits in the lobby in each later call of that
  link, also after `meet.end_meeting`. The host admits the member again.
- The code is in the URLs of Worker requests, so it can be in the logs of invocations. It allows only a request to
  join.
- The revoke of a TURN credential has one try. If it fails, a removed participant keeps the credential for at most
  12 hours. The credential gives a relay only: it gives no track of the meeting.
- The read of a session for tracks without a row needs `GET /sessions/{id}` of the SFU. While that call fails, a
  track from a push or a pull without an answer stays until the next try of the alarm.
- The limits of join requests are for each meeting. A person with the link can use them up, and then a different
  guest waits one minute.
- A pull that the server closed keeps its transceiver in the browser until the next media session.
- The title and the name of the host are visible to each person with the link.
- A change of the SFU app during a call: each SFU session records its app (`participants.sfu_app_id`,
  `pending_closes.app_id`, schema 2 of `MeetingDO`). At the next media call or close, the object finds a session of
  a different app. It drops the rows and the closes of each such session, writes an error log line, and refuses the
  call with `conflict`. The state of each participant then shows `media_session: null`, so each page makes a new
  session on the new app and closes its old connection. The new secret cannot close a track of the old app: those
  tracks end on the SFU by themselves, and no page that follows the server receives them. A page that does not follow
  the server can keep a connection to the old app. Admin › Meet warns before such a save.
- Firefox and Safari on iOS have no automated test.
- Only a browser with `getDisplayMedia` can present: the browser of a computer. The page of a phone has no
  "Present now" button. It shows the screen share of a different participant.
- A screen share sends no sound. The sound of a shared tab is not built yet.
- The page has no selection of the speaker. The sound of the call goes to the default output of the browser.
- The choice of a device stays in the browser. A different browser of the same person has the default devices.
- When the selected microphone disconnects during the call, the page does not open a different microphone. The
  person selects one in **Settings**.
- The host has no operation that stops one screen share. `meet.remove_participant` stops it with each other
  track of the participant. Each participant can present in place of the presenter.
- A presenter whose connection is lost keeps the screen share until its page connects again or the object drops
  the participant for absence (120 seconds). The others see a picture that does not move.
- The shared screen has one quality for each participant: simulcast is not built yet.
- The door of the call of a room is at the join only. A participant that leaves the room during the call stays in
  the call until the host removes it.
- The message of the call of a room shows no live state: the participants and the end are not in the message yet.
  The link of an ended call opens the page of an ended meeting.
- A guest sends plain text only: no files, reactions, threads, edits or deletes. A guest sees the count of files of
  a message, not the files.
- A guest has no in-call messages in the call of a chat room.
- The rule of who can send stays on the room after the end of the meeting. An ended meeting takes no change, so a
  room with the rule `host` keeps it.
- While a push of the rule to the room waits for its next try, the guests have the new rule and the room has the
  rule from before. With a new `host`, the members can still send. With a new `everyone`, the call state of a guest
  says that it can send, and the room still refuses the send.
- A member who writes in the room in Chat gets no sign there that a guest of the call reads the new messages. The
  roster of the call shows the guest to each member in the call.
- The guest view of a message has the number of the message in the room (`seq`) and the version of the room. So a
  guest can tell how many messages and changes the room had before its admission, and reads none of them.
- The room that the first send of a guest makes writes no entry in the activity log of a service account that
  becomes a member. The audit line `chat.guest_message.create_room` records the create.
- The call state of a guest does not show the posting rules of the room: in a room where only some members post,
  `can_send` is true and the send gets `403`.
- A guest gets a new message when the `chat` frame arrives. If the frame is lost, the page reads the changes at most
  30 seconds later.
- A guest that joins the call again reads only the messages from the new admission.
- The meeting decides for each request of a guest, and the chat room then does the read or the send. A request that
  got its grant a moment before the last member left the call still finishes. The grant is for that one request
  only: the next request of the guest gets `403`.
- When the member that is in the call for the longest time leaves or joins again, a new read of a guest starts at
  the join of the next member. The page of the guest keeps the messages that it has, and gets no later change of
  an older message.
- A message of the same millisecond as the admission of a guest does not show for that guest. The meeting and the
  room each read a clock: if the clock of the room is later than the clock of the meeting, a message from the last
  milliseconds before the admission can show.
- A send of a guest that is on its way when the host lets only the host send can still arrive. A retry of a send
  after that change gets `403`, also when the first try stored the message. The message shows at the next read.
- The chat room of a meeting gets only the people who were in the call. An invitee of a calendar event who never
  joins is not a member. A participant who leaves the call or whom the host removes stays a member of the room.
- A person whom the host admits from the lobby to the call of a chat room does not get the chat of the call when
  that person is not a member of the room.
- When a member deletes the chat room of a meeting, `chat.open_meeting_room` refuses that meeting with `not_found`.
  The meeting keeps the id, so the meeting gets no new room.

## Not built yet

1. The sound of a shared tab, the selection of the speaker, simulcast and reactions.
2. Co-hosts, and moderation by an owner or an admin.
3. `meet.list_meetings` and a limit of meetings for each principal.
4. Captions and transcription through the SFU WebSocket adapter and Workers AI, recording, and agent participants.

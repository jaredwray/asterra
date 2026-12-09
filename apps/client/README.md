# `client`: the Asterra app for desktop, iOS and Android

> Status: **phase 1 in progress**. Phase 1 adds the app, the workspaces, the lock and desktop notifications.
> Phases 2 and 3 are **planned**. This README is the plan for three pull requests. Each pull request makes its
> part of this README the contract of the code, and changes the status. The "Spikes" list of each phase gives
> the facts that its pull request must confirm before it builds on them.
> [Phase 1 as built](#phase-1-as-built) records where the code differs from the first plan.

## Goal

A person installs one Asterra app on a computer or a phone. They use it with each Asterra workspace that they
are a member of.

- Save more than one workspace, for example `work.asterra.org` and `work.wingswap.com`, and move between them.
- Use the same app on macOS, Windows, Linux, iOS and Android.
- Lock the app with Face ID, Touch ID, a fingerprint or Windows Hello.
- Get native notifications on the lock screen of a phone and on the desktop.
- Keep the same list of workspaces on each device. No account and no sign-in data go to a server.

The project does not plan IMAP, SMTP, Exchange ActiveSync or CalDAV for now. This app gives the native
experience instead. CalDAV is a possible later layer (see [Later layers](#later-layers)).

## Decisions

| Topic | Decision |
| --- | --- |
| Framework | Tauri 2. One project builds the desktop apps and the iOS and Android apps |
| What the app shows | A thin shell. Each workspace loads its own dock origin in a webview. Thus each instance serves the version of the web app that matches its API |
| Sign-in | The current password and two-step verification, in the webview of the workspace. The app never reads, stores or syncs a session, a token or a password |
| Sync | Only the list of workspaces. The device encrypts the list. The sync server sees no hostname and no identity |
| Desktop notifications | The web app in the app receives a device event on its events socket. Then it asks the app to show a native notification. Nothing leaves the instance |
| Mobile push | A push relay that the Asterra project runs. The instance sends the same encrypted Web Push that it sends to a browser today. An admin must allow the relay |
| Relays | Two separate Workers on their own hosts, as [`apps/website`](../website/README.md) is: `apps/push-relay` and `apps/sync-relay`. They are not part of an instance |
| Not in scope | Passkeys, sign-in through the system browser, discovery by email address, IMAP, SMTP, Exchange ActiveSync, CalDAV, mail notifications, an asterra.org account |

## Architecture

### Layout

| Path | What | Phase |
| --- | --- | --- |
| `apps/client/src-tauri/` | The Tauri adapter (`asterra-client`): the windows, the commands, the lock, the tray, the badge and the notifications. Also `tauri.conf.json`, the capability file and the icons. The repository does not keep `gen/apple` and `gen/android`. CI makes them with `tauri ios init` and `tauri android init` | 1 |
| `apps/client/src-tauri/crates/core/` | `asterra-client-core`: each rule that a test can check, with no Tauri and no webview. The origin rules, the check of `/.well-known/asterra`, the workspace store, the bridge guard, `notify`, the deep link paths, the navigation rules, the lock and the badge | 1 |
| `apps/client/src-tauri/plugins/privacy/` | A local Tauri plugin. It covers the app in the app switcher while the lock is on: `FLAG_SECURE` on Android, a cover view on iOS | 1 |
| `apps/client/shell/` | The bundled UI of the app (React, Vite, TypeScript, its own `styles.css`): the list of workspaces, Add, Settings and the lock screen | 1 |
| `apps/client/native/ios-nse/` | The iOS Notification Service Extension (Swift). It decrypts a push and shows it | 2 |
| `apps/client/native/android-push/` | The Android messaging service (Kotlin). It decrypts a push and shows it | 2 |
| `apps/push-relay/` | A stateless Worker. It forwards encrypted Web Push to Firebase Cloud Messaging (FCM) | 2 |
| `apps/sync-relay/` | A Worker with one `SyncGroupDO` for each sync group. It keeps the encrypted list | 3 |
| `fixtures/client/` | Test vectors for each language: deep link paths, RFC 8291, sealed endpoints, sync blobs | 1, 2, 3 |

The two relays are separate Workers. They share no host, log, secret, rate limit or identifier. The same
operator runs both, and sees the IP address of a device on both. The docs must say this.

### Trust boundaries

| Party | The app trusts it for | The app does not trust it for |
| --- | --- | --- |
| The shell (`tauri://`) | All local commands | n/a |
| The origin of a workspace (a remote webview) | Its own session, the bridge for its own workspace, and the nicknames and the unread dots of the other workspaces (the rail) | The hostnames and the content of the other workspaces, the lock, the sync keys |
| The push relay, Google and Apple | Delivery of a push | Content. They see the FCM token, the VAPID key, the VAPID `sub` (the contact address of the admin), the IP address of the instance, and the time and size of each push |
| The sync relay | Delivery and order of blobs | Content, the names of devices and the true device list. It sees the device public keys, the wrapped keys and the size of each blob |
| A hostname from sync | Nothing, until the person confirms it on that device | n/a |

### The bridge

The bridge is the set of native commands that the web app of a workspace can call. The Rust core enforces these
rules for each call. The capability files alone are not sufficient.

1. Find the saved workspace from the webview that calls. On the desktop, each workspace has its own webview,
   and its label gives the workspace. On mobile, the app has one webview, and the top-level origin gives the
   workspace. Never take a workspace id from the arguments.
2. Refuse a call from a frame of a different origin. The bridge script runs in the top frame only
   (`initialization_script`). The capability of a workspace allows only its origin, and the Rust core compares
   the top-level URL of the webview with the saved origin. A frame of the same origin can still reach
   `window.top`, so the rule is about origins, not frames.
3. Refuse a call when the top-level origin is not exactly the origin of that workspace.
4. Cancel a navigation to a different origin. Open it in the system browser only for an `https:` or a
   `mailto:` URL, and only while the window has the focus, at most 3 at once and then one each 2 seconds. A
   webview tells no user gesture, so the focus and the rate limit replace it.
5. Give each workspace its own webview data store where the platform allows it: `profile_identifier` on
   macOS 14 and later and on Windows, and a data folder on Linux. iOS and Android have one webview, so the
   removal of a workspace deletes the cookies of its origin. No webview API deletes the local storage of one
   origin, so that data stays until a later phase.
6. `switchWorkspace(key)` names a target, not the caller. The key comes from `workspaces()`, and it is valid only
   for the webview that got it, until the app stops.

| Command | Phase | What it does |
| --- | --- | --- |
| `info()` | 1 | Returns the bridge version, the app version, the platform, the lock state and the `device_id` of this workspace |
| `setBadge(count)` | 1 | Sets the unread count on the app icon |
| `notify({ tag, title, body, path })` | 1 | Shows a native notification on the desktop. A click opens `path` in this workspace |
| `showWorkspaces()` | 1 | Shows the list of workspaces. The web app shows **Workspaces** in the account menu when the bridge exists |
| `workspaces()` | 1 | Returns the rail entries: an opaque key, the nickname or null, `current` and an unread dot. Desktop only. It refuses while the app is locked |
| `switchWorkspace(key)` | 1 | Shows the window of that workspace in the place of this window. Only while this window has the focus and the app is not locked, at most 5 at once and then one each second |
| `push.subscribe({ vapidPublicKey, principalId, relay })` | 2 | Asks the OS for permission, and returns `{ endpoint, keys }`, or `denied`. `relay` must be in the official list |
| `push.unsubscribe({ principalId })` | 2 | Deletes the push keys of this workspace and principal |

- `notify()` always puts the nickname or the hostname of the workspace in front of the title. It cuts the title
  and the body to a fixed length, and limits the rate for each workspace. Thus one workspace cannot show a
  notification that looks like a different workspace.
- `path` must match the deep link patterns of `apps/web/public/chat-push.js`. Rust, Swift and Kotlin check the
  same vectors in `fixtures/client/`.
- A new command does not change the bridge version (`v: 1`, `info().bridge`). A web app treats a refused command
  as not available, so a new web app in an older app shows no rail.
- The app sends the DOM event `asterra-native-workspaces` with no data when the answer of `workspaces()` can
  change. The page then calls `workspaces()` again, so the data always goes through the checks of the bridge.
- The web app calls `chat.subscribe_push` itself, with its own session cookie and `expected_principal_id`. The
  Rust core never reads the cookie and never calls an authenticated API. The app injects no script that calls
  the API.

### `/.well-known/asterra`

A public document on the dock host. The app reads it to check that a host is an Asterra instance.

```json
{ "product": "asterra", "host": "work.example.com", "api": 1, "capabilities": { "native_bridge": 1 } }
```

- It has `access-control-allow-origin: *`, a short cache time, no authentication and no cookie.
- It gives capability levels, not the exact version. Thus a stranger cannot find old instances by version.
- It gives no name, no logo and no policy of the organization. The organization has no name or logo setting
  today, and a phishing host can copy them. The app shows the hostname, `/icon-192.png` and a nickname that
  the person sets on the device.
- It is protocol metadata, as the `/.well-known/oauth-*` documents are. It is not an operation and has no MCP
  tool. Its zod schema is in `packages/contracts`, so the dock and the shell use the same schema.

The app saves a workspace origin with these rules:

1. The person types a hostname. The app refuses a scheme other than `https:`, a port, a path, a query, a
   fragment and user information.
2. The Rust core reads `https://<hostname>/.well-known/asterra` with no cookie, a size limit and a timeout.
3. It follows at most one 308 redirect. This is the redirect of an alias host to its canonical host. The target
   must obey the rules of step 1, and its path must be `/.well-known/asterra`.
4. The saved origin is the origin of the final URL. The app saves the workspace only when `host` in the body is
   exactly the hostname of that final URL.
5. When the final hostname is not the typed hostname, the app shows both hostnames. It saves the origin of the
   final URL only after the person confirms that hostname. The bridge accepts only the confirmed origin.
6. A debug build can also save `http://localhost:<port>`, for tests against `wrangler dev`. A release build
   cannot.

### Desktop notifications

A desktop webview has no Web Push. A hidden webview still gets `chat.room`, `chat.unread` and `chat.addressed`
on its events socket. But it gets no `chat.notification`, because that event goes only to an active device with
sound on ([`principal.ts`](../dock/src/identity/principal.ts), `soundListeners`). The plan does not make
notifications from `chat.addressed` in the app, because the server owns the levels, the quiet hours and the
read state.

- `chat.subscribe_push` gets a second transport: `{ transport: "socket", device_id, expected_principal_id }`.
  `device_id` is a random id that the app makes for each workspace.
- The `socket` transport needs the session cookie. A bearer token gets `forbidden`. This transport is for the
  webview of the app only.
- `PrincipalDO` keeps the device row in `chat_push_devices` with the kind `socket`. The endpoint is
  `socket:<device_id>`, and `p256dh` and `auth` are null (a schema change of the object). The row is bound to
  the credential, as a Web Push row is, and counts toward the limit of 32 devices.
- `chat.unsubscribe_push` takes `{ transport: "socket", device_id }` or the current `{ endpoint }`.
- For a `socket` row, the push queue consumer sends the event `chat.device_push` to the events sockets of that
  credential. The same checks apply as for Web Push: the levels, the quiet hours, the read state and
  `viewsRoom`.
- A `socket` row gets delivery also while Web Push is off in Admin › Chat, because nothing leaves the instance.
  Today `handleChatPushBatch` drops each job while no VAPID key exists
  ([`push.ts`](../dock/src/chat/push.ts)). Phase 1 changes this for `socket` rows.
- When no events socket of that credential is open, the consumer throws, so the queue tries again. The waits
  are min(300, 30 × 2^(n−1)) seconds for 5 tries, approximately 13 minutes in total. The `tag` of the
  notification is the message id, so a second delivery replaces the first.
- The web app gets the event. When `content` is `"preview"` and the app is not locked, it reads the sender and
  the text with its own session. Otherwise it shows "New chat message". Then it calls `notify()`.
- Calendar reminders already reach a hidden webview as `calendar.reminder` on the events socket. The web app
  calls `notify()` for them with the same content and lock rules. Only an unlocked app with `"preview"` shows the
  title of the event, and never a title from outside the organization (`untrusted`). Otherwise it shows "Event
  reminder". `chat.device_push` does not carry reminders, and the calendar push path sends to `web_push` rows
  only, so a reminder shows one time.
- The dock sends `calendar.reminder` also during the quiet hours, because the web app shows it in the page. The
  event has `quiet: true` then, and the web app does not call `notify()` for it.
- An events socket lives at most 60 minutes, and then the web app opens a new one.
- After close code 4002 (`replaced`), the web app in the app does not open a new socket, as the web client does
  today. It shows "Asterra is open in too many tabs, so this window gets no notifications", with a button that
  tries again. Thus more than 20 clients of one principal do not close each other in a loop.

**Content setting.** A new setting of the organization, `content: "location" | "preview"`, controls the text
of each notification on each transport: desktop, mobile push and browser push. The default is `"location"`,
which shows no sender and no text. Phase 1 applies it to the desktop app only. The payload of browser push does
not change until phase 2. `chat.get_notification_settings` gives the setting to the web app. While the setting
is `"preview"`, the web app reads it again before each notification with text. Thus a change to `"location"`
applies to the next notification, not only after the next connect of the events socket.

**Lock.** While the app is locked, a notification shows only "<nickname>: New notification". A tap opens the
lock screen first. At start, the desktop app loads the webviews hidden behind the lock screen, so notifications
arrive before the first unlock. A webview shows only after the unlock.

- A timer locks the app when it was in the background for the lock timeout. The lock does not wait for the next
  time that the person opens the app. Thus a notification after the timeout shows no text.
- A notification that the app showed before the lock keeps its text in the notification center of macOS and
  Windows. `tauri-plugin-notification` 2.8.1 cannot remove a shown notification there. The app asks the plugin
  to remove them at each lock, which works on Linux and on a phone only. The docs must say this.

### Mobile push

```
web app ──bridge──▶ native: P-256 keys + auth secret + kid, FCM token
native ──POST /v1/seal {token, vapid, kid}──▶ push relay ─▶ { endpoint, relay_key_id }
web app ──chat.subscribe_push {endpoint, keys}──▶ dock (as for a browser)
dock ──RFC 8291 Web Push + VAPID──▶ push relay ──FCM HTTP v1──▶ phone ─▶ extension or service decrypts and shows
```

**Subscribe**

1. The web app reads the allowed relays from `chat.get_notification_settings`. When the list is empty, it stops
   here, and the device sends nothing to a relay.
2. The web app calls `push.subscribe` with the VAPID public key, the principal id and an allowed relay.
3. Native code asks the OS for notification permission. If the person refuses, the call returns `denied`.
4. Native code makes a P-256 key pair, a 16-byte auth secret and a random key id (`kid`). It binds them to the
   workspace and the principal.
   - iOS: the Keychain, in an access group that the extension shares, `AfterFirstUnlockThisDeviceOnly`, not
     synchronizable.
   - Android: wrapped with a Keystore key.
5. Native code gets the FCM token, and sends `{ token, vapid, kid }` to `https://<relay>/v1/seal`. `<relay>` is
   the relay from step 2.
6. The relay returns `{ endpoint, relay_key_id }`. The endpoint is `https://<relay>/v1/<sealed>`, for example
   `https://push.asterra.org/v1/<sealed>`. Native code refuses an endpoint on a different host.
   `<sealed>` holds the token, the VAPID key and the `kid`, encrypted with a key that only the relay has.
   - Each seal derives its own key with HKDF and a random salt.
   - `<sealed>` carries the relay key id, so the relay key can rotate.
7. The web app calls `chat.subscribe_push`. The dock sends normal Web Push, as it does to a browser
   ([`push.ts`](../dock/src/chat/push.ts)).

**Endpoint lifecycle.** Two seals of the same token give two different endpoints. The dock makes a new row for
each new endpoint ([`notifications.ts`](../dock/src/identity/notifications.ts)). So native code keeps
`{ endpoint, token, vapid, relay, relay_key_id }` for each workspace and principal.

- At each start, native code gets the current FCM token. The web app gives the current VAPID key, and reads the
  allowed relays again.
- When the cached relay is no longer allowed, the web app unsubscribes the old endpoint. Then it selects an
  allowed relay. When no relay is allowed, it stops.
- Native code seals again only when the token, the VAPID key, the relay or the relay key id changed, or when the
  dock removed the subscription. `chat.get_notification_settings` tells the web app if the dock still has the
  endpoint.
- After a new seal, the web app calls `chat.unsubscribe_push` for the old endpoint. Then it subscribes the new
  one.
- When FCM changes the token while the app is closed, push stops until the next start. The docs must say this.
- On an account change in a workspace, the app deletes the keys of the old principal and unsubscribes them.

**Delivery.** The relay does these checks in this order. Then it sends FCM HTTP v1 with the data
`{ k: kid, c: ciphertext }`, the `TTL` of the push and high priority. For iOS it adds an alert with placeholder
text and `mutable-content: 1`.

1. The body is not larger than a fixed size. Otherwise the relay answers 413. FCM limits a payload to about 4 KB.
2. The relay can open `<sealed>`, so the relay key id is known.
3. The JWT `aud` is the origin of the relay, and `exp` is not more than 24 hours ahead.
4. The ES256 signature is correct for the key `k`.
5. `k` is the VAPID key in `<sealed>`.
6. The rate limits for the VAPID key and for the token are not exceeded.

| Case | Answer of the relay |
| --- | --- |
| FCM says `UNREGISTERED`, or the relay key id is not known | 410 |
| The VAPID key is not the sealed key | 403 |
| The JWT is expired or has a wrong `aud` | 401 |
| The body is too large | 413 |
| FCM is over its quota or fails | 429 or 503. The dock tries again |

The dock already removes a subscription for 401, 403, 404 and 410 ([`push.ts`](../dock/src/chat/push.ts)). Then
the endpoint lifecycle above makes a new one at the next start.

**Payload.** The extension has no credential and must not get one. Thus it cannot read the message from the
workspace. Today a push holds only the location of the message ([`web-push.ts`](../dock/src/chat/web-push.ts)).
Phase 2 adds these fields to the encrypted payload:

- `id`: a unique delivery id. `exp`: an expiry time. The extension and the service refuse a push after `exp`,
  and keep a short list of the last ids to refuse a replay.
- When `content` is `"preview"`: `title` (the sender or the room), `body` (at most 140 characters), and the
  title of a calendar reminder. The relay and Google cannot read them, because the dock encrypts the push to
  the device.

The extension and the service put the nickname of the workspace in front of the title, and check `path` with the
same vectors as `notify()`. Without a preview, the notification shows "<nickname>: New chat message".

**Consent of the admin.** Without a rule, one member can send the push metadata of the organization through
asterra.org and Google.

- `packages/contracts` has a fixed list of the official relay hosts.
- `chat.update_push_settings` gets `relay_hosts`: the official relays that the admin allows. It is empty by
  default.
- `chat.subscribe_push` refuses an endpoint on a host in the official list that is not in `relay_hosts`.
- `pushTarget` checks `relay_hosts` again before each delivery, also for jobs in the queue. A removed relay
  gets no more pushes.
- `chat.get_notification_settings` gives the allowed relays to the web app. The public `/.well-known/asterra`
  does not show them.

### Device sync

The sync relay keeps one encrypted blob for each sync group. A group is the set of devices of one person. The
server knows no person, no email and no hostname.

**Content of the blob**

```json
{
  "v": 7,
  "epoch": 2,
  "floor": 4,
  "devices": [{ "id": "d1", "sign": "<ed25519>", "wrap": "<x25519>", "name": "MacBook" }],
  "workspaces": [
    { "host": "work.asterra.org", "order": 0, "counter": 3, "by": "d1" },
    { "host": "old.example.com", "removed_at": 1764892800, "counter": 5, "by": "d2" }
  ]
}
```

- The list of devices in the blob is the true list. A device wraps the content key only to the devices in that
  list. The server copy of the device keys is only for the signatures of requests. Thus a hostile server cannot
  add its own key at the next rotation.
- Each entry has a counter. A merge keeps the entry with the higher counter. For the same counter, a removal
  wins, and then the higher device id (`by`) wins. Thus each order of merges gives the same result.
- A device drops a removal marker 13 months after `removed_at`, and sets `floor` to the current version. A
  device whose last version is lower than `floor` does not merge. It replaces its list with the blob. Thus a
  device that was offline for a long time cannot add a removed workspace again.
- Names and icons of workspaces are not in the blob. Nicknames can go in the blob later.

**Crypto.** All crypto is in the Rust core.

- HPKE (X25519, HKDF-SHA256, ChaCha20-Poly1305) wraps the content key to each device.
- Ed25519 signs each request: the method, the path, the hash of the body, the time and a nonce.
- The blob is ChaCha20-Poly1305. The associated data is the group id, the version and the key epoch. Thus a
  device refuses a blob under a key that a rotation removed.
- The device pads the blob to fixed sizes. Thus the size does not show the number of workspaces.
- A write is compare-and-swap on the version. A device that loses the race reads the blob, merges and writes
  again.
- Each device keeps the highest version that it read, and refuses an older blob. A new device cannot do this
  check for its first blob.

**Add a device.** The new device must know that it joins the correct group, and the group must know that it
adds the correct device.

1. A device of the group shows a QR code. A desktop also shows the same data as text to paste. The code holds
   the group id, the signing key of that device, a 128-bit one-time secret and an expiry of 5 minutes.
2. The new device reads the code and makes its own keys. It sends a join request to the sync relay. The request
   is sealed with a key from the one-time secret, so the relay cannot read or change it.
3. The device of the group opens the request. It shows the name of the new device and a 6-digit code from a hash
   of the secret and the keys of both devices. The new device shows the same code.
4. The person confirms on the device of the group that the two codes match. Then that device adds the new device
   to the list in the blob, wraps the content key to it, and writes.
5. The device of the group accepts one request for each secret. The new device uploads nothing before it reads
   a blob that lists it and that the signing key from the code signed.

A person who photographs the code within 5 minutes can send a request too. Their request shows a different
6-digit code, so the person refuses it. A breached relay together with a photo of the code can defeat this
check. The plan accepts that risk for a list of hostnames.

**Remove a device.** Any device of the group removes it from the list. Then it makes a new content key, adds 1
to the epoch, encrypts the blob again, and wraps the new key to the other devices. The same write removes the
signing key of that device from the server copy. The removed device cannot read or write the next version.

**Recovery (optional).** A person who loses each device can set up recovery before that: 24 words, and an
authenticator app.

- The words give the group locator, a request key and a key that wraps the content key. Thus only a holder of
  the words can find the recovery record and spend a try.
- The server gives the wrapped content key only after a correct authenticator code. It limits the failed tries.
- A recovery removes each old device from the list, makes a new content key and a new epoch, and makes new
  words. Thus a lost or copied device cannot read the next version.
- The recovering device makes its own key pairs, and adds itself to the encrypted list. It wraps the new content
  key to itself, and the recovery request gives its signing key to the server. Then it can write as each other
  device can.
- In the same transaction, the server replaces its copy of the device keys with the key of the recovering device.
  Then it refuses each request that an old key signs.
- The words and the server together can open the list. The server holds the authenticator secret, so the
  authenticator stops a stranger, not the server.
- Without recovery, a person who loses each device adds the workspaces again.

**A synced workspace.** It shows "Added from another device", with the full hostname. The app sends no request
to the host before the person taps it on that device. A request shows the IP address of the person to a host that
they did not choose.

**Not in phase 3.** iCloud Keychain and Android Block Store. A shared identity in iCloud Keychain makes several
devices one device, and then the removal of one device fails. A later layer can sync a join secret that each
device uses to enrol its own keys.

## Phase 1 as built

The first plan of phase 1 had gaps that the code closes in a different way. These decisions are the contract
of the code (F1 to F16 in the pull request):

| # | Topic | What the code does |
| --- | --- | --- |
| F1 | Shell UI | `packages/ui` does not exist. The shell uses React 19 and Vite, and its own `styles.css` with the color names of `apps/web` |
| F2 | Well-known schema | zod in `packages/contracts/src/well-known.ts`, serde in the core crate. Both check `fixtures/client/well-known.json` |
| F3 | Desktop windows | One window for each workspace (label `ws-<id>`), and the shell window `main`. No unstable Tauri feature |
| F4 | Back to the list | The bridge command `showWorkspaces()`. Phase 1 does not change the Android back gesture: at the root of a workspace it closes the app, as in each Tauri app |
| F5 | Frames | Rule 2 refuses a frame of a different origin (see [The bridge](#the-bridge)). The manual checklist tests it |
| F6 | User gesture | No webview gives a gesture bit. The focus and a rate limit replace it (rule 4). The manual checklist tests acceptance criterion 6 |
| F7 | Biometrics | `tauri-plugin-biometric` 2.5.0 on iOS, Android and macOS. `tauri-plugin-biometry` 0.2.8 (MIT) on Windows only |
| F8 | Retry window | The waits of the push queue for a `socket` row (see [Desktop notifications](#desktop-notifications)) |
| F9 | `info()` | It also returns `device_id` and `bridge: 1` |
| F10 | Browser push | The payload does not change in phase 1 |
| F11 | Data stores | `profile_identifier` on macOS 14 and later and Windows, a data folder on Linux, cookie removal on mobile. The minimum macOS is 14.0 and the minimum iOS is 17.0 |
| F12 | Generated projects | The repository does not keep `gen/`. CI runs `tauri android init` and `tauri ios init`. Native code goes in the local plugin `plugins/privacy` |
| F13 | Calendar push | `recordCalendarReminder` returns only `web_push` rows, so a `socket` row never gets a calendar Web Push |
| F14 | Release builds | A build is unsigned when its secrets do not exist. No upload step to a store yet. The desktop files go to the website (`/download`) as an unsigned preview until the signing secrets exist (see [Distribution and updates](#distribution-and-updates)) |
| F15 | Crate licenses | `pnpm licenses:check` also checks the crates. The pull request proposes each policy change. The policy does not get an entry before a review |
| F16 | Privacy cover | `FLAG_SECURE` on Android and a cover view on iOS while the lock is on. The removal of the local storage of one origin on mobile is not done |
| F17 | Workspace rail | The web app draws a rail of the saved workspaces at the left of the product rail, when `workspaces()` answers and 2 or more workspaces exist. A switch shows the window of the target at the position and the size of the caller, then hides the caller. F3 does not change. Not on mobile, and not at 900px and below |
| F18 | Desktop distribution | `release-client.yaml` publishes the desktop files to the private R2 bucket of the website and makes a GitHub Release. A reviewed PR to `apps/website/content/downloads.json` offers them. The Tauri updater checks the website, with a minisign key of its own |

Other facts of the code:

- The bundle id is `org.asterra.app`, a placeholder until open question 2 has an answer.
- Linux bundles are `.deb` and `.rpm` only. No AppImage, so no bundled WebKitGTK (open question 3).
- The shell commands are `workspaces_list`, `workspace_check`, `workspace_add`, `workspace_remove`,
  `workspace_rename`, `workspaces_reorder`, `workspace_open`, `settings_get`, `settings_set`, `lock_status`,
  `lock_unlock`, `lock_now`, `app_info`, `update_status`, `update_check`, `update_install` and `update_later`.
  Only the window `main` on an app URL can call them.
- `workspace_check` returns a token for the checked host. `workspace_add` accepts only a token that is less than
  10 minutes old, so the shell never sends an origin.
- At start, the desktop app loads each workspace in a hidden window, so notifications arrive before the first
  unlock. A closed workspace window hides, and keeps its events socket.
- A tap on a notification while the app is locked shows the lock screen. The path opens after the unlock.
- The app saves the list in `workspaces.json` in the data folder of the app. When it cannot read the file, it
  never writes over it, and the shell shows the reason. A file with an entry that is not valid, with a duplicate
  entry or with more than 32 entries is such a file: the app does not drop the entry. The only entry that the
  app drops is `http://localhost:<port>` in a release build.
- The lock rules:
  - A saved lock starts locked, also when the device has no biometric at that time. The device credential
    unlocks the app. A biometric is necessary only to turn the lock on. Each device can turn the lock off.
  - The app locks at start, at **Lock now**, and after the lock timeout in the background (a timer). On a phone,
    the background starts when the operating system suspends the app.
  - On the desktop, a lock hides each workspace window. It shows the shell only when the person comes back to
    the app, so a lock in the background does not take the focus from a different app.
  - While the app is locked, the shell commands that read or change the list or the settings refuse the call.
    Only `workspace_open`, `lock_status`, `lock_unlock`, `lock_now` and `app_info` answer.
  - `settings_set` saves the file first. The lock changes only after the save.
- The workspace rail (F17):
  - An entry has no hostname, no origin and no id of the store. An entry with no nickname shows "Workspace N".
    The entry of the page itself can show the hostname of the page. The shell says this under each nickname
    field.
  - The rail shows an unread dot, not the count. A change of a count above 0 sends no event.
  - A switch to a workspace that is visible already gives it the focus, and both windows stay. A full-screen or
    minimized caller stays, and the target shows as a window of its own. A workspace that the person added
    after the start loads at its first switch.
  - `switchWorkspace` and `workspace_open` can create a window. They run on a thread of the async runtime, not
    on the main thread: on Windows, the creation of a window in a command on the main thread deadlocks. The
    manual checklist tests on Windows a switch to a workspace that the person added after the start.
  - After a switch, the caller hides, and a second switch from the same page fails until its window has the
    focus again. The rate limit counts each call that passes the lock and focus checks, also a call with a wrong
    key. It reads a clock that does not go back when the system clock changes.
  - The target can show a page with no rail and no account menu: the sign-in page after its session ended, or
    the error page. In the app, these two pages of the web app show a **Workspaces** button, which opens the
    list. The setup page and the invite page have no such button. There, the tray icon or the dock icon opens
    the list.
  - While the app is locked, the app sends no rail event. It sends one event after the unlock.
  - A switch or an open from the shell checks the lock again on the main thread, just before the window shows. A lock
    after the first check thus keeps the window hidden. The unlock then shows the window of an open. The unlock checks the lock again on the main thread too, so a new lock during an unlock keeps each window hidden.
  - Known limits: Wayland ignores the position of a window. A target that serves an older web app shows no
    rail. Then the account menu has **Workspaces**.
  - Command (macOS) or Control + 1 to 9 switches to an entry. The **+** button opens the list. The shortcut does
    nothing at 900px and below, where the rail does not show.
- On iOS and Android, the one webview gets the bridge script, so the web app shows **Workspaces** in the
  account menu. The manual checklist tests on both platforms that this item goes back to the list.
- Supply chain: cargo has no Safe Chain shim. `.cargo/config.toml` keeps a strict 7-day cooldown for crates, as
  pnpm has. Each cargo command in CI uses `--locked`, and `rust-toolchain.toml` pins cargo 1.100.1, the first
  release that reads the cooldown key. A tools test fails when a change removes either cooldown.
  - `--locked` does not check the age of a version that `Cargo.lock` holds. So `tools/licenses/cargo-age.ts`
    reads the publish time of each crate in `Cargo.lock` from the crates.io index, and refuses a crate that is
    younger than 7 days. It runs first in the `core` job, before cargo builds a crate, in each job of
    `release-client.yaml` before its build, and in the `checks` job of `ci.yml`. The
    exceptions are in `tools/licenses/cargo-cooldown.json`, which only the maintainer changes.
  - The first `Cargo.lock` has one exception, which the maintainer approved: `pin-project-lite` 0.2.19, 5 days
    old. crates.io yanked 0.2.8 to 0.2.18, and `tokio` needs 0.2.11 or later. The lockfile got that one entry
    first, then cargo resolved the other crates with the cooldown on. Each other crate is 7 days old or older.
  - The cargo license pass found `Unicode-3.0` (the ICU4X crates, through `url`) and `CDLA-Permissive-2.0`
    (`webpki-root-certs`). `tools/licenses/policy.json` allows `Unicode-3.0` and has an exception for
    `webpki-root-certs`.
- The Tauri crate builds only in CI (`.github/workflows/client.yaml`). The core crate builds and tests on any
  machine with Rust.
- `client.yaml` runs for a pull request only when the change has a file that the app builds from: `apps/client`,
  `fixtures/client`, the files of `packages/contracts` that the shell imports (`package.json`,
  `src/native-bridge.ts`, `src/zod.ts`), the crate age check, `.cargo`, `rust-toolchain.toml` and the workflow.
  - When the shell imports a different file of `packages/contracts`, add it to the two `paths` lists of the workflow.
  - A change to `pnpm-lock.yaml` alone does not start a run. `package.json` pins each direct dependency, the
    `checks` and `test` jobs of `ci.yml` build and test the shell for each pull request, and the run of each
    night builds each platform.
- Each job of `client.yaml` restores the cargo build directory (`src-tauri/target`) from a cache, so cargo
  compiles only what changed.
  - Only a run on `main` saves a cache, and only for a new key. A pull request cannot change a cache.
  - The key has the job, `Cargo.lock`, each `Cargo.toml`, `rust-toolchain.toml` and `.cargo/config.toml`. A pull
    request with a new key uses the newest cache of its job.
  - The cache has no crate file. Cargo downloads each crate in each run and checks it against `Cargo.lock`. The
    crate age check runs before the restore.
  - `release-client.yaml` uses no cache, so a signed build compiles each crate.
  - GitHub keeps 10 GB of caches for the repository and removes a cache that no run used for 7 days. The run of
    each night uses each cache. To make each job build from nothing, change `v1` in the keys.

### Distribution and updates

The desktop app has one public download site: `/download` on the website ([`apps/website`](../website/README.md#downloads)).

- **Version.** The only source is `[package].version` in `src-tauri/Cargo.toml`. `package.json` has the same
  value, and `tauri.conf.json` has none (`shell/test/version.test.tsx`).
- **Release.** `release-client.yaml` builds macOS (one universal app), Windows (NSIS) and Linux (`.deb` and
  `.rpm`). It names each file `Asterra_<version>_<os>_<arch>.<ext>` (`tools/release/client-files.ts`), uploads
  the files, `SHA256SUMS` and `THIRD-PARTY-NOTICES.txt` to R2, and makes the tag `client-v<version>` and a GitHub
  Release. The website offers a release only after a reviewed PR adds its entry to `downloads.json`. A rollback
  is a revert of that PR, or a `rollback` reason on the entry.
- **Update files.** `tauri build` makes no update file and does not get the update key
  (`createUpdaterArtifacts` stays off). After the build, one workflow step signs each update file with
  `tauri signer sign --app-version <version>`. Only that step gets the private key. On Linux and Windows the
  installer is the update file. On macOS, `tools/release/client-files.ts` packs the built `Asterra.app` as
  `.app.tar.gz`: a gzip tar with the `.app` folder at the root, as the Tauri bundler makes it.
- **Unsigned preview.** While the Apple and Windows signing secrets do not exist, the macOS and Windows files have
  no OS signature. The download page labels them "Unsigned preview" and shows the steps that open them.
- **Notices.** `pnpm notices` (`tools/licenses/notices.ts`) writes `src-tauri/THIRD-PARTY-NOTICES.txt` before each
  `tauri build`, and the app ships it as a resource. The mobile build reads the resources before
  `beforeBuildCommand`, so the mobile CI jobs run `pnpm notices` first. It holds the license text of each crate and npm package of
  the app. A package with no license file gets the standard text of a license that it offers. A build that did
  not run the step gets a placeholder from `build.rs`, and the release refuses it.
- **Updater.** `tauri-plugin-updater` is on only when the build has an update host (`ASTERRA_UPDATE_URL`) and the
  public key of the update signature (`ASTERRA_UPDATER_PUBKEY`). `build.rs` refuses a build with only one of
  them. Without both, the app makes no update request, and Settings says "Updates are not available in this
  build".
  - The app checks 30 seconds after the start, then each 24 hours, while **Check for updates** is on (the
    default). After a check with an error, the next check comes after 15 minutes. Each more error doubles that
    time, up to 24 hours (`next_check_wait_ms` in the core). **Check now** in Settings checks also when the
    checks are off.
  - The request is `GET <host>/download/update/<channel>/<target>/<arch>/<bundle_type>/<version>?b=<bucket>`.
    The bucket is a random number from 0 to 99, saved one time. A release in rollout goes to the buckets below
    its rollout. **Check now** sends `b=0`.
  - Before the download, the core checks the offer (`crates/core/src/update.rs`): a higher version, no
    prerelease on the stable channel, a file on the update host under `/download/<version>/`, release notes that
    are the GitHub release of the version, and a signature whose signed file name is the offered file. The file
    name holds the version, so a changed manifest cannot offer a correctly signed old file as a new version. When
    the signature also holds a version, that version must be the offered version.
  - The release signs the version into each signature (`tauri signer sign --app-version`), and
    `plugins.updater.requireSignedVersion` is on in `tauri.conf.json`. After the download, the updater refuses a
    file whose signature has no version or a different version. The check of the file name in the core stays as a
    second layer.
  - The updater verifies the minisign signature before it installs. On Linux the install of a `.deb` or `.rpm`
    asks for the administrator password (`pkexec`).
  - The notice shows only in the window `main`, never over the lock screen. `update_install` refuses while the
    app is locked, and while a check is in progress. One lock guards each change of the update state, so the
    answer of an old check or of the old channel changes nothing. **Later** hides the notice of that version for 7 days. A workspace webview has no update
    command, and no capability allows the commands of the plugin.

## Golden rules

| Rule | How the plan fits it |
| --- | --- |
| Cloudflare only, one origin | The instance does not change. It still sends only outbound Web Push. The relays are Workers that the Asterra project runs, outside an instance, as `apps/website` is. **Exception:** the push relay calls FCM, and FCM calls APNs. An admin must allow it for each organization. Phase 1 adds the shell to the golden rule text in `CLAUDE.md`: the app shell is a user-facing surface that the dock does not serve, but each workspace view is the dock origin |
| Parity | No new operations and no new MCP tools. These operations change: `chat.get_push_settings` and `chat.update_push_settings` (`content`, `relay_hosts`), `chat.subscribe_push` and `chat.unsubscribe_push` (the `socket` transport, and descriptions that no longer say "browser" only), `chat.get_notification_settings` (`content`, allowed relays, endpoint state). New event `chat.device_push`. `/.well-known/asterra` is metadata. The relay APIs are not capabilities of the product, so they are not in `packages/contracts` |
| Humans and agents | The changed operations stay only for people. Tests cover a person (allow), an agent (deny) and a bearer token on the `socket` transport (deny) |
| Partition by owner | A `socket` device row is in `PrincipalDO`. Sync state is in one Durable Object for each group, with no D1 |
| Permissive licenses | `tools/licenses/check.ts` has a cargo pass. A reviewed list of the Gradle and SwiftPM dependencies, with a test, is not done yet. In phase 1 they come only from the Tauri plugins (AndroidX, Apache-2.0). See [Open questions](#open-questions) |
| External content is untrusted | `/.well-known` answers, sync entries and decrypted push fields are plain text with a length limit, never HTML |
| No Cloudflare credentials, deploy from `main` | New environments `relays` and `client-release`, for `main` only. New workflows follow the [workflow rules](../../docs/self-hosting.md#workflow-rules). Pull requests build unsigned apps, and test against `wrangler dev` |
| Design changes update the READMEs | Each phase updates the READMEs in its list |

## Data inventory

| Where | State | Phase |
| --- | --- | --- |
| Each device | `workspaces.json` in the data folder of the app: the list of workspaces and nicknames, the `device_id` and the profile id of each workspace, and the settings (lock, lock timeout, tray). The update choices: `check`, `channel`, the update bucket (0 to 99) and **Later** (a version and a time). The webview data store of each workspace (the session cookie). On Linux, `webviews/<profile>` in the data folder. The start at sign-in is a setting of the operating system | 1 |
| Dock D1 `chat_push_settings` | New column `content` (a migration) | 1 |
| Dock `PrincipalDO` `chat_push_devices` | New column `kind` (`web_push` or `socket`). `p256dh` and `auth` become nullable | 1 |
| Each device | The push keys and the cached seal of each workspace and principal, and the last delivery ids | 2 |
| Dock D1 `chat_push_settings` | New column `relay_hosts` (a migration) | 2 |
| `apps/push-relay` | No stored state and no storage binding. Secrets: `SEAL_KEYS` (key id to key) and the FCM service account. Rate limit bindings. No log of endpoints, tokens or `sub` | 2 |
| Each device | The device keys of sync, the highest version that it read, and the key epoch | 3 |
| `apps/sync-relay` `SyncGroupDO` | The padded blob, the version, the device public keys, the wrapped keys, the open join requests (5 minutes), the optional recovery record (wrapped key, authenticator secret, failed tries), the time of the last write. An alarm deletes a group after 13 months with no use | 3 |

## Threat model

- **A script attack (XSS) in one workspace** reaches the bridge of that workspace only. The commands are few,
  return no secret, and put the name of the workspace in front of each notification. `workspaces()` gives that
  page the nickname of each saved workspace, the number of workspaces, their order, and an unread dot for each.
  It gives no hostname, no origin and no stable id, and nothing while the app is locked. A person who puts a
  hostname in a nickname shows that hostname to each workspace.
- **A workspace page sees the unread dots of the others.** It learns the time at which a different workspace
  gets its first unread item, or loses its last one. It does not learn the count.
- **A workspace page can switch the person to a different workspace.** The core accepts a switch only while the
  app is not locked and the window of the caller has the focus, with a rate limit. No webview gives a user
  gesture bit. So a hostile page that has the focus can switch at a time that it selects. The target takes the
  place of the caller, so a click that the person starts can land in the target workspace. The maintainer
  accepted this risk for phase 1. An input guard after a switch needs a test on each platform first.
- **A hostile host** gets a confirm tap, the full hostname, and no request before the tap.
- **A breach of the push relay** gives metadata. The attacker can drop pushes. A replay fails after `exp`, and
  the device refuses an id that it saw. The attacker gets no content and cannot make a new notification.
- **A hostile instance** can push only to the devices that subscribed to it, because the sealed endpoint holds
  its VAPID key.
- **A breach of the sync relay** gives ciphertext and the size of each group. It can show an old blob to a new
  device, or different blobs to different devices. A device that read a version refuses older ones.
- **The app lock** is a privacy screen. It does not encrypt the session cookie in the webview store. The docs
  must say this.
- **"No identity"** has limits. Cloudflare sees IP addresses, and the group id is a stable pseudonym. The relays
  do not log addresses, but the docs must not promise more than that.
- **An iOS extension cannot hide a notification.** If decryption fails, for example before the first unlock after
  a restart, the placeholder text shows. Android does not deliver to an app that the person stopped by force,
  and some battery savers stop delivery. The docs must say this.

## Phases

Each phase is one pull request. Each phase works end to end without the next one.

### Phase 1: the app, workspaces, the lock and desktop notifications

**Goal.** A person installs a signed test build, and adds two workspaces. They sign in to each workspace, move
between them, and lock the app with biometrics. On the desktop, they get native notifications.

**In scope**

- `apps/client` for macOS, Windows, Linux, iOS and Android.
- The shell: the list, Add by hostname, change the order, a nickname, and Remove, which deletes the data of the
  workspace.
- The check of a host with `/.well-known/asterra`, and the origin rules.
- The bridge with `info`, `setBadge`, `notify`, `showWorkspaces`, `workspaces` and `switchWorkspace`, and the
  navigation rules.
- The lock:
  - Face ID and a fingerprint on iOS and Android through the Tauri biometric plugin.
  - Touch ID on macOS and Windows Hello through `tauri-plugin-biometry` (community).
  - It asks at start and after a time in the background, and covers the snapshot in the app switcher.
  - A lock that is on stays on when the device has no biometric (see [Phase 1 as built](#phase-1-as-built)).
  - No lock on Linux.
- On the desktop: a tray icon, close to the tray, start at sign-in, and desktop notifications.
- The workflow `release-client.yaml` (`workflow_dispatch`, environment `client-release`). It signs test builds
  for TestFlight, an internal Android track, and the desktop.

**Out of scope.** Mobile push, sync, public store releases, passkeys.

**Dock and web app**

- The route `GET /.well-known/asterra`, with its schema in `packages/contracts`.
- The `socket` transport, the event `chat.device_push`, the `content` setting and Admin › Chat.
- Delivery to `socket` rows while Web Push is off.
- `apps/web/src/lib/pageTitle.ts` calls `setBadge` when the bridge exists.
- The web app calls `notify()` for `chat.device_push` and `calendar.reminder` when the bridge exists.
- The workspace rail at the left of the product rail (F17).

**Tests**

- workerd:
  - the shape and the headers of `/.well-known/asterra`, and the 308 of an alias host;
  - delivery to a `socket` device obeys the levels, the quiet hours and `viewsRoom`;
  - delivery to a `socket` device works while Web Push is off;
  - the consumer tries again when no events socket of that credential is open;
  - sign-out stops delivery;
  - the `socket` transport refuses an agent and a bearer token;
  - an audit line for each change of `content`.
- `cargo test`: the origin and label checks, the saved-origin rules, the workspace store, the length and rate
  limits of `notify`, the deep link vectors, and the rules of the workspace rail (the fields of an entry, the
  keys, the lock, the focus and the rate limit of a switch).
- Vitest: the shell, and the native branch of the web app with a fake bridge.
- Accessibility checks of the shell.
- The pull request has a manual checklist for the five platforms, on the signed test builds.

**CI**

- `pnpm verify` adds the lint, types, tests and build of the shell, and the cargo license pass.
- A new `client` job on Ubuntu runs `cargo fmt --check`, `cargo clippy` and `cargo test --locked` when
  `apps/client/**` changes.
- macOS, iOS and Android build jobs run when `apps/client/**` changes, and each night on `main`.

**Docs.** This README, the READMEs of the dock, chat and the web app, the repository map, the golden rule and the
commands in `CLAUDE.md`, and the toolchain in `docs/development.md`.

**Acceptance criteria**

1. `GET /.well-known/asterra` returns the schema with no authentication and no cookie.
2. The app does not save a host that has no `/.well-known/asterra`.
3. The app saves an alias host as its canonical host, after the person confirms the canonical hostname.
4. The app does not save a host whose `host` value is not the hostname of the final URL.
5. A bridge call fails from a frame that is not the top frame, and from an origin that is not the saved origin.
6. A link to a different origin opens in the system browser only after a user gesture.
7. After the removal of a workspace, the same host asks for sign-in again.
8. With the lock on, no content of a workspace shows before the person authenticates.
9. After a restart with the lock on, a mention before the first unlock shows a generic desktop notification.
10. On the desktop with the window hidden, a mention shows one native notification with the name of the
   workspace.
11. On the desktop with the room open, focused and active, a mention shows no notification.
12. With `content` set to `"location"`, a desktop notification shows no sender, no message text and no event title.
13. A rail entry holds no hostname of a different workspace.
14. While the app is locked, `workspaces()` and `switchWorkspace()` refuse the call.
15. A switch from a window that does not have the focus fails.

**Spikes**

- IPC from a remote origin under the CSP of the dock (`connect-src 'self'` in `apps/web/public/_headers`). Tauri
  must use its postMessage path.
- Capabilities that the app adds at runtime for hosts that the person adds.
- A separate webview data store for each workspace on each platform.
- Session cookies that stay after a restart in WKWebView and in Android WebView.
- The quality and the license of `tauri-plugin-biometry`.
- Timers and sockets of a hidden webview on macOS and Windows.
- Cargo, Gradle and SwiftPM under Safe Chain (see [Open questions](#open-questions)).

### Phase 2: mobile push

**Goal.** Notifications on the lock screen of a phone, with a link to the message, for each workspace whose admin
allows the relay.

**In scope**

- `apps/push-relay`: seal, delivery, the FCM client, the size limit, rate limits, logs and metrics with no
  endpoint, token or `sub`.
- The iOS extension and the Android service, with RFC 8291 decryption, the expiry and replay checks, and the
  deep link vectors.
- The bridge commands `push.subscribe` and `push.unsubscribe`, and the endpoint lifecycle.
- The native push branch in `apps/web/src/lib/chatPush.ts` (today `supportsPush()` needs a service worker).
- Dock: `relay_hosts`, the check at subscribe time and at delivery time, the payload fields `id`, `exp`,
  `title` and `body`, and Admin › Chat.
- The capability `native_push` in `/.well-known/asterra`.
- The workflow `deploy-push-relay.yaml`.
- The release workflow adds the FCM configuration files from the `client-release` environment. Pull request
  builds have no push.

**Out of scope.** APNs without FCM, UnifiedPush, mail notifications, sync.

**Tests**

- workerd, relay (FCM is a stub):
  - a VAPID key that is not the sealed key gives 403;
  - a wrong `aud` or an expired JWT gives 401;
  - `UNREGISTERED` and an unknown relay key id give 410;
  - a body over the limit gives 413;
  - the rate limits;
  - a seal and an open give the same values;
  - the Worker config has no storage binding.
- workerd, dock:
  - a relay host that the admin did not allow is refused at subscribe time;
  - with `relay_hosts` empty, `chat.get_notification_settings` gives no relay;
  - a removed relay host gets no delivery, also for a job in the queue;
  - no preview fields when `content` is `"location"`;
  - the largest preview fits the size limit;
  - an audit line for each change of `relay_hosts`.
- Vitest: the endpoint lifecycle of the web app (new token, new VAPID key, new relay key id, removed
  subscription, a relay that the admin removed), and no call of `push.subscribe` while no relay is allowed.
- Vectors in `fixtures/client/`: RFC 8291 Appendix A, a ciphertext from `encryptPush` of the dock, an expired
  push and a replayed push. XCTest and JUnit run them.
- A live smoke test of the relay runs only in the deploy workflow.

**Docs.** `docs/self-hosting.md` › Web Push (the relay, what leaves Cloudflare, consent), the chat README (the
payload, the data inventory), the README of `apps/push-relay`, and a privacy note.

**Acceptance criteria.** Criteria 4 and 5 are observable only after the merge, because the relay deploys from
`main`. Before the merge, the fixture tests and the relay tests against the FCM stub stand in for them.

1. The relay refuses a push to a sealed endpoint with a different VAPID key, and sends nothing to FCM.
2. After a rotation of the VAPID keys, the old endpoint answers 403. The app seals and subscribes again at its
   next start, and the dock has one row for the device.
3. With `relay_hosts` empty, the app sends no request to the relay, and the subscription of a relay endpoint fails.
4. With the app closed, a mention shows a notification, and a tap opens the message in the correct workspace.
5. With the app locked, the notification shows no sender and no text.
6. The extension and the service refuse an expired push and a replayed push.

**Spikes**

- An FCM plugin (`tauri-plugin-push-notifications`, `tauri-plugin-mobile-push`, `tauri-plugin-fcm`), or our own
  small Swift and Kotlin code.
- The extension target in the generated Xcode project of Tauri: regeneration, the shared Keychain group,
  signing. This is the highest risk of the plan.
- The check of an FCM token at seal time with `validate_only`.

### Phase 3: device sync

**Goal.** The list of workspaces is the same on each device of a person, with no account.

**In scope**

- `apps/sync-relay` and the sync code in the Rust core.
- Add a device, remove a device, optional recovery, and the "Added from another device" state.
- Logs and metrics of the sync relay with no IP address and no group id.
- The workflow `deploy-sync-relay.yaml`.

**Out of scope.** iCloud Keychain, Block Store, an account, sync of nicknames, discovery by email address.

**Tests**

- workerd, `SyncGroupDO`:
  - a compare-and-swap conflict;
  - the refusal of a signature of a removed device;
  - the refusal of a replayed request;
  - one join request for each secret, and expiry after 5 minutes;
  - recovery lockout, and a try without the request key from the words;
  - the size and device limits;
  - the expiry alarm.
- `cargo test`:
  - the merge rules: each order of merges gives the same result, also for the same counter;
  - the floor: a device below the floor replaces its list;
  - the refusal of an older blob and of an old epoch;
  - the device list in the ciphertext;
  - the padding sizes;
  - the 6-digit code;
  - the vectors in `fixtures/client/`.
- Integration: two simulated devices against the Worker in `wrangler dev`.

**Acceptance criteria**

1. The server never receives a hostname in plain text. A test checks the stored bytes and the fixed sizes.
2. A device refuses a blob with a lower version than the version that it read.
3. A removed device cannot read the next version.
4. A key that is in the server copy of the device keys, but not in the encrypted list, gets no wrapped key.
5. A new device that joined a group the person did not confirm uploads nothing.
6. After a recovery, no old device can read or write the next version, and the recovering device can write it.
7. The app sends no request to a synced host before the tap.

**Spikes**

- The camera for the QR code on a desktop.
- Abuse limits for the creation of groups.

## Open questions

These need a decision from the maintainer.

**Questions that block phase 1**

1. **Safe Chain.** Cargo, Gradle, SwiftPM and CocoaPods have no Safe Chain shim, and `AGENTS.md` forbids a
   package manager without one. Who can build the app, and with which supply chain control (`--locked`,
   `cargo-deny` or `cargo-vet`)? Phase 1 uses `--locked`, a committed `Cargo.lock`, the strict 7-day cooldown
   of `.cargo/config.toml` and the cargo license pass. Only CI builds the Tauri crate.
2. **Store accounts and app ids.** Which legal entity owns the Apple Developer and Google Play accounts? Which
   bundle id, for example `org.asterra.app`? An app id does not change later, and the Keychain group and FCM
   depend on it.
3. **Licenses.** A Linux AppImage bundles WebKitGTK (LGPL). Accept, or ship `.deb` and `.rpm` only? The license
   of `tauri-plugin-biometry` is not verified.
   - Decided: `tools/licenses/notices.ts` writes `THIRD-PARTY-NOTICES.txt` with the license files of each crate
     and npm package (this includes the CDLA-Permissive-2.0 text of `webpki-root-certs`). The app ships it, and
     each release publishes it next to the files.
4. **Signing secrets.** The Apple certificate and App Store Connect key, the Android keystore, Windows code
   signing and macOS notarization. Until they exist, the desktop files are an unsigned preview. Desktop
   auto-update is in phase 1: who owns the update key (`tauri signer generate`), and where is its offline copy?
   Which host is the update host (`ASTERRA_UPDATE_URL`, for example `https://dev.asterra.org`)? The app keeps
   the host of its build, so decide it before the first public file.
5. **Session lifetime.** Decided in jaredwray/asterra#300. A session ends after 30 days without use, and an
   admin can set an absolute limit (identity README › Session lifetime). The app stays signed in while the
   person opens it at least one time in 30 days. A device row is bound to its credential, so notifications
   stop when the session ends. This question does not block phase 1.
6. **Content default.** Is `"location"` the correct default for `content`?
7. **Linux lock.** A passphrase, or no lock?

**Questions that block phase 2**

8. **Firebase.** Which Google account owns the Firebase project? The Firebase SDKs are Apache-2.0, but Android
   pulls in Google Play services, which is not open source. Is F-Droid a goal? Is the license of the FCM plugin
   acceptable?
9. **Hostnames.** `push.asterra.org` and `sync.asterra.org`? A development pair of relays needs its own Firebase
   project and app id.
10. **Privacy.** A privacy policy for the relays: what Google and Apple see, retention, and an abuse contact.
11. **Apple guideline 4.2.** Apple can refuse an app that is only a website. Is a review workspace with a demo
    account available?
12. **Cost.** Is the push relay free for each self-hosted instance with no end? Which quota for each VAPID key?

## Later layers

- Sign-in through the system browser with OAuth and PKCE, and then passkeys.
- Mail notifications through the same push paths.
- Discovery by email address with a TXT record such as `_asterra.example.com`. It needs a DNS-over-HTTPS service,
  which is a new external dependency, and a confirm step before any request to the host.
- iCloud Keychain and Block Store for a join secret.
- APNs without FCM, and UnifiedPush for Android without Google Play services.
- CalDAV in the calendar module, for the calendar apps of each platform.

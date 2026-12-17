# `client`: the Asterra app for desktop, iOS and Android

> Status: phase 1 is **built**. Phase 1 adds the app, the workspaces, the lock and desktop notifications.
> Phases 2 and 3 are **planned**. This README is the plan for three pull requests. Each pull request makes its
> part of this README the contract of the code, and changes the status. The "Spikes" list of each phase gives
> the facts that its pull request must confirm before it builds on them.
> [Phase 1 as built](#phase-1-as-built) records where the code differs from the first plan, and
> [which facts a person must still confirm on a device](#not-confirmed-on-a-device).
>
> [Offline mode](#offline-mode): phases 4 and 5 are **built**. Phase 6 is **planned**, as one more pull request.
> It does not need phases 2 and 3. [Phase 4 as built](#phase-4-as-built) and [Phase 5 as built](#phase-5-as-built)
> record where the code differs from the plan.

## Goal

A person installs one Asterra app on a computer or a phone. They use it with each Asterra workspace that they
are a member of.

- Save more than one workspace, for example `work.asterra.org` and `work.wingswap.com`, and move between them.
- Use the same app on macOS, Windows, Linux, iOS and Android.
- Lock the app with Face ID, Touch ID, a fingerprint or Windows Hello.
- Get native notifications on the lock screen of a phone and on the desktop.
- Keep the same list of workspaces on each device. No account and no sign-in data go to a server.
- Open a workspace with no network, read the saved mail, chat and calendar, and send later
  ([Offline mode](#offline-mode): the open with no network is built, the saved data and the send later are planned).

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
| Offline mode | The web app keeps its own files and an encrypted start record on the device (phase 4, built), and an encrypted copy of recent data (phase 5, built). Phase 6 adds an outbox (planned). The web app does this only in the app. An admin must allow it, and the person must turn it on for the device |
| Relays | Two separate Workers on their own hosts, as [`apps/website`](../website/README.md) is: `apps/push-relay` and `apps/sync-relay`. They are not part of an instance |
| Not in scope | Passkeys, sign-in through the system browser, discovery by email address, IMAP, SMTP, Exchange ActiveSync, CalDAV, mail notifications, an asterra.org account |

## Architecture

### Layout

| Path | What | Phase |
| --- | --- | --- |
| `apps/client/src-tauri/` | The Tauri adapter (`asterra-client`): the windows, the commands, the lock, the tray, the badge and the notifications. Also `tauri.conf.json`, the capability file and the icons. The repository does not keep `gen/apple` and `gen/android`. CI makes them with `tauri ios init` and `tauri android init` | 1 |
| `apps/client/src-tauri/crates/core/` | `asterra-client-core`: each rule that a test can check, with no Tauri and no webview. The origin rules, the check of `/.well-known/asterra`, the workspace store, the bridge guard, `notify`, the deep link paths, the navigation rules, the lock and the badge | 1 |
| `apps/client/src-tauri/crates/core/src/offline.rs` | The choice and the key of offline mode (`OfflineStore`): the states, the end of the key, the highest time and the file `offline.json` | 4 |
| `apps/client/src-tauri/crates/core/src/reach.rs` | The rule that selects the "Cannot reach" screen: the ready mark of the page, the probe of `/.well-known/asterra` and a grace time | 4 |
| `apps/client/src-tauri/plugins/privacy/` | A local Tauri plugin. It covers the app in the app switcher while the lock is on: `FLAG_SECURE` on Android, a cover view on iOS | 1 |
| `apps/client/shell/` | The bundled UI of the app (React, Vite, TypeScript, its own `styles.css`): the list of workspaces, Add, Settings and the lock screen. Phase 4 adds the "Cannot reach" screen | 1, 4 |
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
| The origin of a workspace (a remote webview) | Its own session, the bridge for its own workspace, the offline choice and key of its own workspace (phase 4), and the nicknames and the unread dots of the other workspaces (the rail) | The hostnames and the content of the other workspaces, the lock, the sync keys |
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
| `offline.get()` | 4 | Returns the offline state of this workspace: `off`, or the principal, the state and the key of the saved data ([Offline mode](#offline-mode)). It refuses while the app is locked |
| `offline.set({ principalId, state, until })` | 4 | Sets the offline state of this workspace for one principal: `on`, `closing` or `off`. `until` is the end of the key. `off` deletes the key. It refuses while the app is locked |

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
{ "product": "asterra", "host": "work.example.com", "api": 1, "capabilities": { "native_bridge": 1, "offline": 1 } }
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

### Offline mode

> Status: phase 4 (the saved app) and phase 5 (the saved data) are **built**. Phase 6 is **planned**. The text
> below is the plan. [Phase 4 as built](#phase-4-as-built) and [Phase 5 as built](#phase-5-as-built) record where
> the code differs from it.

With no network, the app opens a workspace and shows the mail, the chat and the calendar that it saved. It keeps
new messages until the network comes back.

**Where the code goes.** [`apps/web`](../web/README.md) is the only product UI. The webview of a workspace loads
it from the dock origin, so the app has no second copy of Mail, Chat or Calendar. Thus offline mode is code of
`apps/web` that runs only when the bridge exists. A browser does not change. `apps/client` gets only the choice
of the person, the key of the saved data and the "Cannot reach" screen.

Offline mode has three parts. Each part is one phase, and each phase works without the next one.

| Part | What it does | Where | Phase |
| --- | --- | --- | --- |
| The saved app | A service worker keeps the files of the web app, so a workspace opens with no network | `apps/web`. The choice and the key are in the Rust core | 4 |
| The saved data | An encrypted IndexedDB store keeps the answers of read operations | `apps/web` | 5 |
| The outbox | A queue keeps new items that wait for the server, and sends them later | `apps/web` | 6 |

The three parts run on the dock origin of the workspace. Thus the session cookie, the bridge guard and the origin
rules do not change. The dock gets one setting and no sync service. The instance sends nothing new, and the
device sends nothing to a new host.

**When it is on.** Offline mode is on for one person in one workspace on one device. Each of these must be true:

1. The page runs in the app, so the bridge exists.
2. The instance supports it: `/.well-known/asterra` has the capability `offline` at level 1 or higher.
3. An admin allows it. The setting of the organization is `offline: "off" | "app"`. The default is `"off"`.
4. The person turned it on for this device, in the settings of the web app.

- Two new operations read and change the setting: `directory.get_offline_settings` and
  `directory.update_offline_settings`. They follow `directory.get_session_settings` and
  `directory.update_session_settings`. Each person can read the setting. Only an owner or an admin changes it,
  with a credential that holds each human scope.
- The capability shows only that the instance has the feature. It does not show the setting of the organization.
- The web app reads the setting at each start and at each `hello` of the events socket. An events socket lives
  at most 60 minutes, so an open window learns a change in that time. The device saves the last answer.
- When an admin sets `"off"`, the app deletes the saved app and the saved data at that read. If the outbox has
  records that wait, the state becomes `closing`. Otherwise it becomes `off`.

**The choice and the key.** The Rust core keeps the choice of gate 4, not the web app. A different person can
sign in to the same workspace. Also, a webview cannot delete the storage of one origin on a phone.

The core keeps one state for each workspace:

| State | Meaning |
| --- | --- |
| `off` | The core has no principal and no key for the workspace |
| `on` | Offline mode is on for one principal. The core has a random key that encrypts each saved record |
| `closing` | Offline mode is off, but the outbox has records that wait. The core keeps the key until the outbox is empty |

| Command | What it does |
| --- | --- |
| `offline.get()` | Returns `{ state: "off" }`, or `{ state, principalId, key }` for the states `on` and `closing` |
| `offline.set({ principalId, state, until })` | Sets the state for this principal. `on` makes a new key when the core has no key for this principal. `closing` keeps the key. `off` deletes the principal and the key. `until` is the end of the key |

- `offline.get` takes no principal. Thus a start with no network gets the principal and the key first, and then
  reads the saved answer of `account.whoami` with that key.
- When the server answers, the web app compares the principal of the session with the principal of the core. If
  they are different, a different person signed in, and the web app sets `off`.
- A sign-in needs the server. The web app deletes the saved data of an ended session before it shows the sign-in
  page, and it does the comparison before it shows a page after a sign-in. Thus a session of a second person
  never exists together with readable data of the first person.
- With no network, the app shows the saved data to the person who holds the device. No server can confirm the
  session then, so the app lock is the guard.
- The core cannot examine the session: the cookie is HttpOnly, and with no network no server can confirm it.
  Thus the core gives the key to the page of the saved origin, while the app is not locked. The lock and the end
  of the key are the guards, not the principal.
- The key has an end, `until`. The web app sends the end of the session at each sync, and the core cuts a value
  that is more than 30 days ahead. After that time, the core deletes the key and sets `off`, also when no page
  runs. The core uses the highest time that it saw, so a clock that goes back does not move the end.
- One workspace has at most one principal. A call of `offline.set` for a different principal deletes the key of
  the first one. Thus the records of the first person are not readable, also when the page did not delete them.
- In the state `closing`, the web app keeps only the outbox. It removes its service worker and the saved data,
  and the outbox takes no new record. When the outbox is empty, the web app sets `off`.
- In the state `off`, the web app removes its service worker and each saved record of the origin.
- The removal of a workspace deletes its state and its key. On iOS and Android, no webview API deletes the
  storage of one origin (rule 5 of [the bridge](#the-bridge)). The removal of the key closes that gap for the
  data of offline mode.
- Both commands refuse the call while the app is locked. After an unlock, the app sends the DOM event
  `asterra-native-lock` with no data, on each platform. The page then calls `offline.get` again.
- A page that got the key keeps it in memory after a lock, as it keeps its session. Thus a hidden window saves
  answers and sends the outbox while the app is locked. A page that starts while the app is locked reads no saved
  data before the unlock.

#### The saved app

- The build of `apps/web` writes a list of its files, with a hash for each file, and a build id. The build id is
  the name of the entry script, which has a hash. [`newVersion.ts`](../web/src/lib/newVersion.ts) reads that name
  today.
- A service worker at the root scope keeps the files of the list. The web app registers it only while offline
  mode is on. The worker of chat push has its own scope (`/chat-push/<principal id>/`) and does not change.
- The service worker keeps a file only when its bytes match the hash in the list. A build is complete when each
  file of its list is on the device. The dock answers a request for a removed file with the page of the app, so a
  check of the status is not sufficient.
- The service worker answers only a page of the app and a file under `/assets/`. It never answers a path that
  the Worker owns: `/api/`, `/auth/`, `/ws/`, `/dl/`, `/blob/`, `/mcp`, `/oauth/`, `/.well-known/`, `/hooks/` and
  `/healthz`. Phase 4 puts that list in `packages/contracts`, so the dock and the service worker use one list.
  Thus the service worker keeps no content of a person and no credential.
- The saved page keeps the response headers of the instance, which include the Content Security Policy.
- A page load asks the network first. When the server does not answer in a short time, the service worker gives
  the saved page. The version check then runs when the server answers.
- With no network, the two calls of the start fail: the setup status (`GET /auth/setup`) and `account.whoami`.
  The web app then starts with the saved answer of `account.whoami`, which the key encrypts. It shows a banner,
  "You are offline", with the time of the last sync.
- The first contact with the server does the real checks. If the session ended, or the instance needs setup, the
  app deletes its saved data and shows the sign-in page or the setup page.
- A page with no saved data shows "Not available offline".
- When a workspace does not load and has no saved app, the shell shows "Cannot reach <workspace>" with a
  **Try again** button. Today the webview shows its own error page.

**New versions of the web app.** Without offline mode, each load gets the current build of the instance. A saved
copy can be older than that build, so these rules apply:

- The web app compares its build id with the build id of the instance at these times:
  - at each start;
  - when the network comes back;
  - at each `hello` of the events socket, which is at least one time each 60 minutes;
  - when the window gets the focus.
- When the instance has a new build, the service worker downloads its files next to the files of the old build.
  The open page keeps its files until it loads again.
- A start with no network uses the newest build that is complete on the device.
- A window that is hidden and has no open work loads the new build by itself. On the desktop, a workspace window
  stays loaded for days, so this rule is necessary.
- A visible window shows "New version available" with a **Reload** button. A window with open work shows it too.
  Neither loads again by itself. The composer of Mail has the same rule today.
- Open work is a list that phase 4 defines in one place: a composer with text, a save in progress, an upload, a
  call of Meet, and a record of the outbox in a send. Each feature reports its open work to that list.
- After the network comes back, the version check runs before the outbox sends. A window that can load the new
  build does that first, and the new build sends the outbox. A window with open work keeps its build and sends.
  The API accepts an older build, as it accepts a browser tab that stays open today.
- Each record of the outbox has a format version, so a new build reads the records of an older build.
- The native app has its own update path ([Distribution and updates](#distribution-and-updates)). Offline mode
  does not change it.

#### The saved data

- The store is the IndexedDB database `asterra-offline` on the origin of the workspace. Each record is AES-GCM
  ciphertext under the key of `offline.get`.
- Each read of the web app is one call of the typed client ([`api.ts`](../web/src/lib/api.ts)). A wrapper saves
  the answer of each operation in a fixed list, by operation and input. When the network fails, the wrapper
  returns the saved answer and marks it as saved.
- The list of the first version:
  - Mail: the mailboxes, the labels, the thread lists and the threads.
  - Chat: the rooms, the messages and the replies.
  - Calendar: the events of a window. The app saves each entry by its occurrence key: `occurrence_id`, or the
    event id for an event with no series. When `calendar.list_changes` reports a change, the app reads the window
    again, as the page does today.
  - Drive: the lists that the person opened. Docs and Sheets: each doc and each sheet that the person opened.
  - The names of the people in these answers.
- The store does not keep attachments, the bytes of files, search results, the admin pages, AI answers or Meet.
- The wrapper removes each field that is a credential before it saves, for example `signin_code` of
  `mail.list_threads`. It keeps each other field with no change. Thus the `untrusted` marks stay, and the page
  shows a saved answer by the same code as a new answer.
- A doc or a sheet that the app opens from the store is read-only. Phase 5 does not change an editor that is
  open when the network stops.
- With no network, a change shows "This needs a connection", and the app does not keep it. The chat outbox of
  today is the exception. A change of a read marker that the open of a thread or a room makes is not sent, and
  shows no message.

**Sync.** The app also reads ahead, so the person has data that they did not open.

- Mail has no change feed. The app reads the newest threads of a mailbox again only when the version of
  `mail.get_profile` changes. It does this at most one time in a fixed interval.
- Chat reads the changes of the newest rooms with `changed_after`. Calendar reads `calendar.list_changes`.
- Fixed limits apply to the count, the age and the total size of the records
  ([open question 16](#open-questions)). The app removes the oldest records first.

**Access that ends.** The store must not keep data that the person can no longer read.

- A saved list of mailboxes, rooms or calendars can get a new answer. The app then deletes the saved data of
  each one that left the list.
- A saved thread stays only while a saved thread list of its mailbox names it. The sync applies the deleted
  messages that `changed_after` reports.
- An answer of `forbidden` or `not_found` deletes the saved record of that read.

**The end of the saved data.** A new field of `account.whoami` gives the end of the session: the idle limit or
the absolute limit, whichever is first. At each sync, the web app sends that time to the core as `until`. The
core deletes the key at that time. Thus the saved data does not stay readable longer than the session can, also
when an admin sets a short limit. Phase 4 has no such field, so it sends 30 days from the sync.

The app deletes the data of a workspace at these times:

| Event | What the app deletes |
| --- | --- |
| A sign-out, or a sign-in as a different person | The saved app, the saved data, the outbox and the key. The state is then `off`. The chat messages that wait have this rule today ([web README](../web/README.md#data-inventory)) |
| The first contact shows that the session ended | The saved data. The state and the key stay for the next sign-in of the same person, until the end of the key. For the outbox, see [open question 17](#open-questions) |
| The end of the key is past | The core deletes the key and sets `off`. The web app then removes the saved app, the saved data and the outbox |
| The instance needs setup | The saved app, the saved data, the outbox and the key |
| An admin sets `"off"`, or the person turns offline mode off | The saved app and the saved data. The state is `closing` until the outbox is empty. Then the state is `off`, and the key goes |
| The removal of the workspace | The choice and the key. On the desktop, the app also clears the webview data store |

- With no network, a sign-out cannot end the session on the server, and today the app stays signed in. With
  offline mode on, a sign-out with no network deletes the data of the first row at once. The app keeps a mark,
  and ends the session at its first contact with the server.

#### The outbox

One record of the outbox holds the operation, the input, a format version and a random key. The key is also the
`idempotency_key` of the call, so a second try makes no second item. The design follows the chat outbox of the
web app ([`outbox.ts`](../web/src/features/chat/outbox.ts)).

| Change | With no network |
| --- | --- |
| `chat.post_message`, `mail.send`, `calendar.create_event` | The outbox keeps it. Each has an `idempotency_key`, which the server keeps for 24 hours |
| Read, star, archive and label of mail, and the read marker of a room | Not available in the first version. A late change also applies to messages that came after it, which the person did not see ([Later layers](#later-layers)) |
| `calendar.update_event`, `calendar.delete_event`, and each save of Docs and Sheets | Not available. The web app sends `base_revision`, and the server refuses an old revision with `conflict` |
| Each change of Drive, each upload, and mail with a new file | Not available. A record with the bytes of a file is too large for the first version |

- The page shows a record of the outbox on top of the saved data, with the mark "Waiting". The saved answers do
  not change, so **Discard** only removes the record.
- The outbox sends after the session check and the version check, in the order of creation.
- It tries again after a network error, a 5xx answer and `rate_limited`. Each other error makes the record
  failed. Then the person selects **Retry**, **Edit** or **Discard**.
- A send can end with no answer. After 24 hours, the server does not know the key, so the outbox does not send
  such a record again by itself. The record becomes failed.
- **Retry** of such a record first tells the person that the first item can exist, and asks them to confirm. It
  then makes a new record with a new key. It does not use the old key again.
- **Edit** makes a new record with a new key. If the first send has no known result, the app tells the person
  that the first item can exist.
- A record that waits longer than a fixed limit does not go by itself. The person confirms it first
  ([open question 17](#open-questions)).
- The outbox sends only while the app is open. On a phone, it sends at the next time that the person opens the
  app.
- The server does each authorization check at the time of the send. The outbox adds no operation and no
  capability.
- With offline mode off, and in a browser, the chat outbox of today does not change: it stays in `soldock-chat`,
  and a message fails after three tries. With offline mode on, a chat message uses the new outbox and waits for
  the network.
- `soldock-chat` has no encryption. When the state becomes `on`, the web app moves each record of `soldock-chat`
  to the new outbox, and deletes it from `soldock-chat`. Thus the app with offline mode on keeps no chat message
  as plain text. A sign-out and a sign-in as a different person clear `soldock-chat` as today.

#### Webviews

A service worker and IndexedDB are features of the webview of each platform. The plan assumes these facts, and
the first spike of phase 4 tests them:

- iOS allows a service worker in `WKWebView` only for the domains of a list in the app bundle (App-Bound
  Domains). The app does not know the host of a workspace at build time.
- WebView2 on Windows, Android WebView and WebKitGTK allow a service worker for each `https:` origin.
- The plan has no fact for `WKWebView` on macOS.

A platform with no service worker gets the saved data and the outbox while the app stays open. It cannot start
with no network until a different start path exists ([open question 14](#open-questions)).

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
| F14 | Release builds | A build is unsigned when its secrets do not exist. The desktop files go to the website (`/download`) as an unsigned preview until the signing secrets exist (see [Distribution and updates](#distribution-and-updates)). The mobile jobs of a release sign a test build and upload it to the internal test track of Google Play and to TestFlight when their secrets exist (F19) |
| F15 | Crate licenses | `pnpm licenses:check` also checks the crates. The pull request proposes each policy change. The policy does not get an entry before a review |
| F16 | Privacy cover | `FLAG_SECURE` on Android and a cover view on iOS while the lock is on. The removal of the local storage of one origin on mobile is not done |
| F17 | Workspace rail | The web app draws a rail of the saved workspaces at the left of the product rail, when `workspaces()` answers and 2 or more workspaces exist. A switch shows the window of the target at the position and the size of the caller, then hides the caller. F3 does not change. Not on mobile, and not at 900px and below |
| F18 | Desktop distribution | `preview-client.yaml` publishes the desktop files of a preview build to the private R2 bucket of the website. It makes no tag and no GitHub Release. `release-client.yaml` does the same for a release, and makes a draft GitHub Release that an admin publishes. A reviewed PR to `apps/website/content/downloads.json` offers them. The Tauri updater checks the website, with a minisign key of its own |
| F19 | Mobile test builds | Only `release-client.yaml` signs a mobile build and sends it to a store. The job `android-store` signs the bundle with `jarsigner`, then `tools/release/play-upload.ts` uploads it to the internal test track of Google Play. The iOS job signs with a distribution certificate and its profile, and the job `ios-store` uploads the `.ipa` file to TestFlight with `altool` and an API key of App Store Connect. The store jobs start after the `publish` job, one time for each version (see [Distribution and updates](#distribution-and-updates)) |
| F20 | Gradle and SwiftPM licenses | `tools/licenses/native.json` is the reviewed list. `pnpm licenses:check` reads the Gradle and SwiftPM build files of each crate. It refuses a dependency that the list does not have, and a statement that it cannot read. The Android job of `client.yaml` does the same for the Android project that `tauri android init` writes |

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
    `preview-client.yaml` and `release-client.yaml` before its build, and in the `checks` job of `ci.yml`. The
    exceptions are in `tools/licenses/cargo-cooldown.json`, which only the maintainer changes.
  - The first `Cargo.lock` has one exception, which the maintainer approved: `pin-project-lite` 0.2.19, 5 days
    old. crates.io yanked 0.2.8 to 0.2.18, and `tokio` needs 0.2.11 or later. The lockfile got that one entry
    first, then cargo resolved the other crates with the cooldown on. Each other crate is 7 days old or older.
  - The cargo license pass found `Unicode-3.0` (the ICU4X crates, through `url`) and `CDLA-Permissive-2.0`
    (`webpki-root-certs`). `tools/licenses/policy.json` allows `Unicode-3.0` and has an exception for
    `webpki-root-certs`.
  - `Cargo.lock` holds the Android library and the Swift package of each Tauri plugin. Their Gradle and SwiftPM
    dependencies have no license field that the check can read. So a person reads the license of each one in
    its package metadata and adds it to `tools/licenses/native.json` (F20). The list has the license of a Maven
    package by `<group>:<artifact>`, of AndroidX by the group prefix `androidx.*`, and of a Swift package by its
    URL. The check reads each `dependencies` block of a Gradle file, and each plugin with a version of its
    `plugins` block. A statement that the check cannot read fails the check, for example a dependency from a
    version catalog, or a call of `dependencies.add`.
  - Limits of F20: the check reads the dependencies that a build file names. It does not read the packages that
    Gradle adds for them (the transitive ones), and it does not open a script that a file applies
    (`apply from`). `THIRD-PARTY-NOTICES.txt` does not list the Gradle and SwiftPM packages yet. The check does
    not read a test configuration (`testImplementation`, `androidTestImplementation`): no build of the app
    resolves it.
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
  - `preview-client.yaml` and `release-client.yaml` use no cache, so a signed build compiles each crate.
  - GitHub keeps 10 GB of caches for the repository and removes a cache that no run used for 7 days. The run of
    each night uses each cache. To make each job build from nothing, change `v1` in the keys.

### Not confirmed on a device

The pull requests of phase 1 did not run the app on a device. A session cannot build the Tauri crate, and it has
no signing secret. CI builds the app for each platform. The tests cover the core, the shell, the dock and the web
app. A person must confirm these facts on a test build of each platform, with the manual checklist of the pull
request that completed phase 1:

- The spikes of [phase 1](#phase-1-the-app-workspaces-the-lock-and-desktop-notifications):
  - A bridge call from the dock origin works under `connect-src 'self'`: Tauri uses its postMessage path.
  - A capability that the app adds at run time works for a host that the person adds after the start.
  - Each workspace has its own cookies and storage on macOS, Windows and Linux.
  - A session cookie stays after a restart of the app in `WKWebView` and in Android WebView.
  - A hidden webview keeps its timers and its events socket on macOS, Windows and Linux.
  - Windows Hello works with `tauri-plugin-biometry`.
- The acceptance criteria that only a device can show: 5 (a frame of a different origin), 6, 7, 8, 9, 10 and 11.
- The release jobs with real secrets: the macOS signature and notarization, the Android signature and the upload
  to Google Play, and the iOS signature and the upload to TestFlight (F19).

The automated tests cover the other acceptance criteria:

| Criterion | Test |
| --- | --- |
| 1 | `apps/dock/test/well-known.test.ts` |
| 2, 3, 4 | `crates/core/tests/well_known.rs` and `store.rs`, `shell/test/shell.test.tsx` |
| 5 (the origin and the label) | `crates/core/tests/bridge.rs` |
| 6 (the focus and the rate limit) | `crates/core/tests/nav.rs` |
| 8, 9 (the rules of the lock) | `crates/core/tests/lock.rs` and `notify.rs`, `shell/test/shell.test.tsx` |
| 10, 11 (the delivery and its checks) | `apps/dock/test/chat-device-push.test.ts`, `crates/core/tests/notify.rs` |
| 12 | `apps/web/test/nativeNotifications.test.ts`, `apps/dock/test/chat-device-push.test.ts` |
| 13, 14, 15 | `crates/core/tests/rail.rs` |

### Distribution and updates

The desktop app has one public download site: `/download` on the website ([`apps/website`](../website/README.md#downloads)).

- **Version.** The only source is `[package].version` in `src-tauri/Cargo.toml`. `package.json` has the same
  value, and `tauri.conf.json` has none (`shell/test/version.test.tsx`).
- **Preview build.** `preview-client.yaml` builds macOS (one universal app), Windows (NSIS) and Linux (`.deb` and
  `.rpm`). It names each file `Asterra_<version>_<os>_<arch>.<ext>` (`tools/release/client-files.ts`) and uploads
  the files, `SHA256SUMS` and `THIRD-PARTY-NOTICES.txt` to R2. The website offers a build only after a reviewed
  PR adds its entry to `downloads.json`. A rollback is a revert of that PR, or a `rollback` reason on the entry.
  - The version of a preview build is `<version>-<UTC date and time>`, for example `0.2.0-20261216051303`. The
    workflow gives it to `tauri build` with `--config`, so `Cargo.toml` and `Cargo.lock` do not change.
  - A preview build is on the preview channel. It has no tag and no GitHub Release. Its notes are the commits of
    its build. The workflow stops when the tag `client-v<version>` exists: then the version of `Cargo.toml` must
    be raised.
  - A release has the version of `Cargo.toml`, the tag `client-v<version>` and a GitHub Release.
    `release-client.yaml` builds it with the same desktop jobs. A workflow cannot make a tag, so a separate job
    makes a draft GitHub Release with the files, and an admin publishes it
    ([Self-hosting › Make a release](../../docs/self-hosting.md#make-a-release)).
  - The desktop jobs of `client.yaml` build with a preview version too, and run the `copy` step of
    `tools/release/client-files.ts`. So a pull request shows that each bundler accepts the version.
- **Update files.** `tauri build` makes no update file and does not get the update key
  (`createUpdaterArtifacts` stays off). After the build, one workflow step signs each update file with
  `tauri signer sign --app-version <version>`. Only that step gets the private key. On Linux and Windows the
  installer is the update file. On macOS, `tools/release/client-files.ts` packs the built `Asterra.app` as
  `.app.tar.gz`: a gzip tar with the `.app` folder at the root, as the Tauri bundler makes it.
- **Two build steps.** The workflows compile the app with `tauri build --no-bundle`, and then make the bundles
  with `tauri bundle`. The first step runs the build of the shell, `pnpm notices` and cargo, and gets no signing
  secret. Only the second step gets the Apple secrets. It runs no `beforeBuildCommand` and no cargo build. It
  starts the Tauri CLI with `pnpm exec`, not through a script of `package.json`. The desktop jobs of
  `client.yaml` use the same two commands.
- **Unsigned preview.** While the Apple and Windows signing secrets do not exist, the macOS and Windows files have
  no OS signature. The download page labels them "Unsigned preview" and shows the steps that open them.
- **Mobile test builds (F19).** The jobs `android` and `ios` of `release-client.yaml` build the app. The jobs
  `android-store` and `ios-store` upload to the stores. [Self-hosting › Mobile test builds](../../docs/self-hosting.md#mobile-test-builds)
  lists the secrets.
  - Only a release goes to a store. The mobile jobs of `preview-client.yaml` sign nothing and upload nothing:
    their build has the version of `Cargo.toml`, which is the version of the release.
  - A store upload cannot be undone. So the store jobs need the `publish` job: a store gets a version only after
    its desktop files are in the bucket, and the bucket refuses the files of a different run. When a store job
    fails, a person runs the failed job of the same run again. The mobile jobs need the `aikido-gate` job, as
    the desktop jobs do.
  - Android: the job `android` has no environment and gets no secret. The job `android-store` gets the bundle as
    an artifact, signs it with `jarsigner` and the upload keystore, and checks the signature. It runs no build
    and installs no package, so no build script runs next to the keys. Without the keystore, the bundle is not
    signed and the job uploads nothing.
  - `tools/release/play-upload.ts` uploads the signed bundle with the Google Play Developer API and a service
    account. It uses Node only, and no package. It makes one edit (the bundle, the release of the track, the
    commit), so a step that fails changes nothing. It refuses the track `production`: phase 1 has no public
    store release. Only this step gets the service account.
  - iOS: with the signing team, a distribution certificate and its profile, `tauri ios build` signs the app.
    Xcode signs in the build, and `tauri ios build` has no separate bundle command. So the two build steps of
    the desktop are not possible here: the step that compiles the app also gets the certificate. The API key of
    App Store Connect can do more than a certificate, so that step does not get it. Only the job `ios-store`
    gets the key: it uploads the `.ipa` file to TestFlight with `altool`, and runs no build. Without the
    secrets, the job `ios` builds for the simulator.
  - A store accepts each version one time. The Android version code comes from `major`, `minor` and `patch`, and
    the iOS build number is the version. A release has no prerelease part, so each release has its own number.
  - The first Android bundle goes to the Play Console by hand: Google Play reads the application id and the
    signature from it. The application id is the bundle id, which does not change later (open question 2).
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

## Phase 4 as built

Phase 4 of [offline mode](#offline-mode) differs from the plan in these decisions. They are the contract of the
code:

| Decision | What the code does | Why |
| --- | --- | --- |
| The check of the saved page | The file list (`asterra-build.json`) has a SHA-256 for each file under `/assets/`, but no hash of the page. The service worker keeps the page `/` only when its entry script is the build id of the list | The page of a build changes from deploy to deploy only in the name of the entry script. A zone feature of Cloudflare can change the bytes of HTML, so a hash of the page can fail with no cause |
| The end of the key | At each sync, the web app sends `until` as now plus 30 days, the idle limit of a session (`SESSION_LIMITS.idleDays`) | `account.whoami` had no field for the end of the session. Phase 5 adds `session_ends_at` and sends it ([Phase 5 as built](#phase-5-as-built)) |
| No `closing` | The core accepts `closing`, but the web app does not use it. A turn off, the setting `"off"`, a sign-out, a setup and a sign-in as a different person remove the saved app and the saved data, and set `off` at once | Phase 4 has no outbox. The outbox comes in phase 6 |
| The offline start | A start with no network shows a page of its own (`OfflineStart.tsx` in `apps/web`): the offline banner, the person, "Not available offline", **Try again** and **Workspaces**. It does not show the full shell | Phase 4 has no saved data of Mail, Chat or Calendar. Phase 5 removes this page and shows the full shell ([Phase 5 as built](#phase-5-as-built)) |
| Gate 2, the capability | No code reads the capability `offline`. The web app does not read it, and the Rust core checks only `native_bridge` | The instance serves the web app, so a build with offline mode runs only on an instance that has the feature |
| The setting on the device | The device does not save the last answer of `directory.get_offline_settings`. The web app reads it at the start, at each `hello` of the events socket and after an unlock | A start with no network reads only the start record and the state of the core |
| The tests of an ended session | One Vitest test covers the two plan bullets for an ended session (`apps/web/test/boot.test.ts`) | The deletion of the saved answer and the order before the sign-in page are one behavior |
| The test of the path list | The test of `isWorkerPath` moved from `apps/dock/test/config.test.ts` to `packages/contracts/test/app-paths.test.ts` | The list moved to `packages/contracts/src/app-paths.ts`. The dock and the service worker import it from there |
| A sign-out with no network | The web app removes the saved app, the saved data and the key at once, also when the server does not answer. It keeps no mark for a later sign-out on the server. The session stays until the person signs out with a network, or until its end | The mark of the plan needs a record that stays after the removal. It waits for phase 6, with the outbox |
| The reload for a new version | A hidden window with no open work loads again only after the service worker has each file of the new build. Each check asks the service worker again until then | A load on a slow network can give the saved page of the old build. That page finds the new build and loads again, with no end |
| The check of the kept files | Each sync examines each kept file against the file list of the server, and writes the page and the mark again. The service worker answers a file only from a complete build that has the file in its list | A script of the page can write to a cache. A mark from an earlier sync does not prove the files |
| A file asks the network first | A request for a file under `/assets/` asks the network first, as a page load does. The service worker gives a kept file only on a network failure, on no answer in 3 s, on an error status, or when the dock answers with the page of the app for a removed file. The plan does not say how a file loads | A script of the page can write a cache, a mark and a list, so the service worker cannot prove a kept file. With the network, the page and the files come from the server. Thus a browser always runs the removal at the start. The names of the files do not change, so the HTTP cache of the webview still answers them fast. An open page of an older build still gets a file that the server removed |
| The end of a session during a sync | `sessionEnded` counts the end and deletes the records at once. A sync that started before the end does not write the start record, or deletes it after its write | A sync can wait minutes for the service worker, and the sign-in page must not wait. Without the count, that sync writes the answer of `account.whoami` again after the sign-in page shows |
| The removal at the start | At each start, the web app removes a service worker of the root scope and the caches of offline mode when it runs in a browser, or when the state of the core is not `on`. A sync does the same when the state is not `on` for the person of the session | A page that starts in a locked app gets no state, so the start cannot apply the rules. A script attack can register the service worker in a browser |
| A device with no service worker | The turn-on refuses, makes no key, and shows "This device does not support offline mode." | A webview with no service worker cannot keep the app, for example iOS without App-Bound Domains |
| The retry of the offline start | The web app asks the server again on `online`, when the window gets the focus, each 30 s, and after `asterra-native-lock` | The plan says only that the app connects again by itself |

Other facts of the code:

- The Rust core has `offline.rs` (`OfflineStore`) and `reach.rs`. The adapter adds the bridge commands
  `bridge_offline_get`, `bridge_offline_set` and `bridge_page_ready`.
- The key store is a file (open question 15): `offline.json` in the local data folder of the app, not the roaming
  folder. The file has the version 1. On Unix, the app writes it with the mode `0600`, then renames it. A missing,
  damaged or unknown file reads as empty, so each workspace is `off`.
- `bridge_offline_set` applies a change to a copy, saves the copy, then replaces the state in memory. Thus a save
  that fails changes nothing, and the caller gets the error. `bridge_offline_get` and the timer keep in memory
  the removal of an ended key also when the save fails.
- The key is 32 random bytes in standard base64. A principal id is 1 to 128 letters, digits, `_` and `-`.
- The core keeps the highest time that it saw (`high_ms`) in the file. It deletes each ended key at the start,
  when the app comes to the foreground, at each offline command, and on a timer of 15 minutes.
- A save of `offline.set` that fails is an error for the page. A save of `offline.get` that fails is not: the
  ended key is gone in memory.
- At the start, the core deletes each entry of a workspace that the list does not have. It does not do this when
  it cannot read the list.
- After an unlock, the app sends `asterra-native-lock` into each workspace webview on the desktop, and into the one
  webview on mobile when it shows a workspace.
- The "Cannot reach" rule (`reach.rs`) uses two signals for each page load:
  - The page is ready: the bridge script finds the mark `data-asterra-shell` of the web app and calls
    `bridge_page_ready`. The error page of a webview has no such mark. A page of the saved app has it.
  - The probe: at the start of each load, the app reads `/.well-known/asterra` of the workspace.
  - A load starts where the app asks for it: at the creation of a workspace window, and at each navigation that
    the app does (**Try again**, an open that loads again, the navigation of the one webview on mobile). The
    report of the webview (`PageLoadEvent::Started`) is not sufficient. On `WKWebView` (macOS and iOS), that
    report comes only after the server answered, so a load with no network gives none.
  - The first report after the app asked is the same load, and starts no second watch (`Reach::on_started`).
    Each other report is a new load, for example a reload that the page does.
  - The navigation rule starts no watch. It also runs for a frame and for a navigation in the same page, and
    Tauri gives it only the URL. A watch from there can hide a page that is ready.
  - A ready page, or a probe with the status 200, shows the workspace. A failed probe with no ready page 4 s
    after the start of the load shows the "Cannot reach" screen. A new load stops the watch of an older load.
- On the desktop, the app hides a visible workspace window that cannot reach the server, and shows the shell with
  the screen. A window that loads hidden at the start stays hidden. On mobile, the one webview goes to the shell
  fragment `#/unreachable/<id>`.
- The shell screen (`shell/src/screens/CannotReach.tsx`) shows "Cannot reach <name>", **Try again** and **Back to
  the workspaces**. **Try again** opens the workspace. On the desktop, the app loads the start page again when the
  last load has no ready page.
- The removal of a workspace deletes its offline entry and its reach state.

Known limits of phase 4:

- `bridge_page_ready` names no load. A call from an old page that arrives after a new load started makes the new
  load ready. If that new load then fails, the webview shows its error page and not the "Cannot reach" screen.
  The page cannot know the token of its load, and a rule on time can hide a saved page that is ready. The time
  for this is the few milliseconds of one bridge call.
- A clock that jumps ahead and comes back keeps `high_ms` high. The web app sends `until` as the time of the
  clock plus 30 days. While that `until` is not after `high_ms`, each `offline.set` with `on` gives `off`, and
  the person cannot turn offline mode on. This occurs after a jump of more than 30 days. After a smaller jump,
  a key ends before its 30 days.
- With offline mode on, each start call waits 8 s at most for the server. On a slow link, a start can thus show
  the offline start while the server is in reach. The retry rules then load the workspace.
- The open-work list has only the kinds of the plan. Other forms with a change that is not saved are not in the
  list, for example the event editor of Calendar. A hidden window with such a form loads the new build.
- The service worker cannot examine the files of the build of the open page when the server has a newer build.
  It has no trusted list for that build. Those files go at the next load of the window.
- The Tauri adapter code builds only in CI. The core crate tests cover `offline.rs` and `reach.rs`.

## Phase 5 as built

Phase 5 of [offline mode](#offline-mode) differs from the plan in these decisions. They are the contract of the
code. The code is in `apps/web/src/offline/` ([web README](../web/README.md#offline-mode)).

| Decision | What the code does | Why |
| --- | --- | --- |
| The end of the session | `account.whoami` gives `session_ends_at`: the stored end of the session, or the absolute limit when it is first. It is null for an API token and an OAuth connection. Each sync sends it to the core as `until`. With null, the web app sends now plus 30 days | The handler has no request, so it cannot know the renewal that the same request makes. The stored end is a lower limit. A later sync sends the later end |
| When a saved answer shows | The wrapper gives a saved answer only after a network failure (a `TypeError` of `fetch`). It never gives one after an error answer of the server, also not after `5xx`, `rate_limited` or a slow answer. While the connection is down, it gives the saved answer first and does not wait for the network. Before each saved answer, it asks the core if the key is still live. A key that ended closes the store. A locked app gives no saved answer | A slow answer is not proof of no network. A saved answer after an error of the server can hide that access ended |
| The record names | The name of a record is a base64url HMAC-SHA-256 of the operation and the canonical input. The HMAC key comes from the key of the core with HKDF (info `asterra-offline names v1`). A second store `meta` keeps the time, the size, the family and the operation of each record, with HMAC names for its group (the mailbox, the room or the calendar), its thread and its version tag | The names and the meta must not show ids of mailboxes, rooms, threads or calendars. The limits and the removals need to find records with no decryption |
| The list of saved operations | One list, `SAVED_OPERATIONS` in `savedOperations.ts`. Mail: mailboxes, profile, labels, splits, thread lists of a view or a split, threads and messages. Chat: rooms, a room, messages, replies and custom emoji. Calendar: events, shared calendars and one event. Drive: lists with no search, items, about, shared drives, docs and sheets. Directory: principals with no search, without the fields that a role gives (`description`, `created_by`, `mail_approval`). A mailbox with no `mail.read` keeps no saved data | The plan names only the families. A search and a list with a filter are not saved. A role and a scope can end |
| Drive, Docs and Sheets | Saved only when the person opens them. No read-ahead. Their access ends by `forbidden` or `not_found`, by the age limit, and by the end of the key | Drive has no change feed for a person, and the plan names only opened docs |
| The read-ahead of mail | The personal mailbox, then the team and delegated mailboxes, 10 at most. The inbox and the first page of each split. A mailbox is read again when its profile version changes, at most one time in 5 minutes. The threads are read 4 at a time, 100 at most in one run. The next run reads the rest | The plan does not give these limits. They keep one run short |
| The read-ahead of chat | The rooms that the person joined, 20 at most, in the order of the list. A new room gets its last 100 messages. A room with a newer version gets its changes with `changed_after`. With more than one page of rooms, it also reads the starred view, as the room list does. The feed has no reply that is only in its thread, but a reply changes the version of its first message. So a changed message deletes the saved replies of its thread only. A new page of the room that the open page saves does the same: it compares the versions with the saved page | The plan names `changed_after`, but not the replies |
| The saved calendar | One record for each calendar, in one time zone: a read in a different zone replaces the record. It keeps the entries by their occurrence key and the ranges that it covers, each with the time of its last read. A read with no network gets an answer only for a range that the saved ranges cover fully, with the time of the oldest of them. The read-ahead covers 4 weeks back to 12 weeks ahead from midnights in the zone of the device, with each whole week at the two ends, and reads the window again when `calendar.list_changes` reports a change | One record for each window cannot answer a different week. A range that is not covered has no proof that it is empty |
| A change with no network | Each operation that is not read-only fails with "This needs a connection." `chat.post_message` keeps its network error, so the chat outbox of today keeps the message. The read markers of Mail and Chat fail with no message. The open of a saved thread does not mark it read | The plan rule. The outbox is phase 6 |
| The offline start | A start with no network shows the full shell with the offline banner ("You are offline. Last sync: …"). Mail, Chat, Calendar, Drive, Docs and Sheets show from the saved data. Each other page shows "Not available offline" with **Try again** and **Workspaces**. `OfflineStart.tsx` is gone | Phase 5 has saved data for these pages |
| The saved mark | Each page with a saved answer shows "Saved · <time>". When the network comes back, the page reads again and the mark goes | The plan rule |
| Docs and Sheets from the store | A saved doc or sheet opens as a viewer, with "This is a saved copy. You cannot change it with no connection." A saved answer that comes after a live answer does not replace the live one. A live answer replaces the saved copy. When the network comes back, a saved doc, sheet or Drive list loads again in full, so `forbidden` or `not_found` shows the error and the copy goes | An editor that is open when the network stops keeps its state. It must not take an old copy |
| The sync | The data sync runs after each sync of offline mode, and each 5 minutes while the window shows. While the connection is down, the web app asks the server again each 30 s, on `online` and on the focus of the window | The plan does not give a time |
| The limits | The values of the proposal of [open question 16](#open-questions), and also: each record older than 30 days goes. Each sync first removes the old records, then the oldest records while the total is over 200 MB | The decision is still open |

Known limits of phase 5:

- The store saves only what the person opened or what the read-ahead reads. A mailbox, a room or a week that the
  device never read shows "Not available offline. This is not saved on this device."
- The saved data of a shared calendar, a drive list, a doc and a sheet stays until a `forbidden` or `not_found`
  answer, the age limit or the end of the key. A sync does not prove that the person can still read it.
- The total size is the size of the ciphertext. The webview can count more, for example for the IndexedDB
  overhead. The spike below measures the quota.
- A write to the store that fails, for example at the quota, is not an error for the page. The record then is not
  saved.
- The record `sync` and the start record have no meta, so the limits do not remove them.
- A room after the first 20 and a mailbox after the first 10 get no read-ahead. Thus a deleted chat message in
  such a room stays in the saved page until the age limit (30 days) or the next open of that room.
- The read-ahead reads a team mailbox or a delegated mailbox only when the person has the scope `mail.read` in it.

Facts that a person must confirm on a device, with the manual checklist of the pull request of phase 5:

- The quota of IndexedDB in each webview, and when a webview removes data by itself. On iOS and Android, each
  workspace shares one webview data store.
- The time to encrypt and decrypt a large thread list on a phone.
- Acceptance criterion 5: after the removal of a workspace on iOS and on Android, its key does not exist. The
  core test `the_removal_of_a_workspace_deletes_its_choice_and_its_key` covers the logic.

The automated tests of phase 5:

| Criterion | Test |
| --- | --- |
| 1, 2 | `e2e/tests/offlineMode.spec.ts` |
| 2 (read-only) | `apps/web/test/savedData.test.ts` |
| 3, 8, 9 | `apps/web/test/savedData.test.ts` |
| 4 | `apps/web/test/boot.test.ts`, `apps/web/test/offlineMode.test.ts` |
| 5 (the logic) | `crates/core/tests/offline.rs` (`the_removal_of_a_workspace_deletes_its_choice_and_its_key`) |
| 6 | `apps/dock/test/sessions.test.ts`, `apps/web/test/offlineMode.test.ts`, `crates/core/tests/offline.rs` (`after_the_end_the_state_is_off_also_after_the_clock_goes_back`) |
| 7 | `apps/web/test/savedData.test.ts` |
| The sync and the limits | `apps/web/test/savedSync.test.ts` |

## Golden rules

| Rule | How the plan fits it |
| --- | --- |
| Cloudflare only, one origin | The instance does not change. It still sends only outbound Web Push. The relays are Workers that the Asterra project runs, outside an instance, as `apps/website` is. **Exception:** the push relay calls FCM, and FCM calls APNs. An admin must allow it for each organization. The golden rule text in `CLAUDE.md` names the shell: the app shell is a user-facing surface that the dock does not serve, but each workspace view is the dock origin |
| Parity | No new operations and no new MCP tools. These operations change: `chat.get_push_settings` and `chat.update_push_settings` (`content`, `relay_hosts`), `chat.subscribe_push` and `chat.unsubscribe_push` (the `socket` transport, and descriptions that no longer say "browser" only), `chat.get_notification_settings` (`content`, allowed relays, endpoint state). New event `chat.device_push`. `/.well-known/asterra` is metadata. The relay APIs are not capabilities of the product, so they are not in `packages/contracts` |
| Humans and agents | The changed operations stay only for people. Tests cover a person (allow), an agent (deny) and a bearer token on the `socket` transport (deny) |
| Partition by owner | A `socket` device row is in `PrincipalDO`. Sync state is in one Durable Object for each group, with no D1 |
| Permissive licenses | `tools/licenses/check.ts` has a cargo pass, and a pass for the Gradle and SwiftPM dependencies of the crates against the reviewed list `tools/licenses/native.json` (F20). In phase 1 they come only from the Tauri crates and plugins (AndroidX, Material, Jackson and coroutines with Apache-2.0, and `swift-rs`). See [Open questions](#open-questions) |
| External content is untrusted | `/.well-known` answers, sync entries and decrypted push fields are plain text with a length limit, never HTML |
| No Cloudflare credentials, deploy from `main` | New environments `relays` and `client-release`, for `main` only. New workflows follow the [workflow rules](../../docs/self-hosting.md#workflow-rules). Pull requests build unsigned apps, and test against `wrangler dev` |
| Design changes update the READMEs | Each phase updates the READMEs in its list |

[Offline mode](#offline-mode) fits the rules as follows:

| Rule | How offline mode fits it |
| --- | --- |
| Cloudflare only, one origin | No new service. The saved app, the saved data and the outbox are on the device, on the dock origin of the workspace. The dock gets one setting |
| Parity | Two new operations for the setting of the organization, with REST and MCP. `account.whoami` gets one field, the end of the session. The saved data comes only from current read operations, and the outbox calls only current operations. Thus offline mode adds no UI-only path. The choice for one device is state of the device, as the lock is |
| Humans and agents | An owner or an admin changes the setting, with a credential that holds each human scope. Tests cover an owner (allow), a member (read only), an agent (deny), a service account (deny) and a token without each human scope (deny). An agent has no offline mode |
| Partition by owner | The setting is one row in D1, as `session_settings` is. The data of a device stays on that device |
| Grow in layers | Three phases. Each phase works end to end without the next one. The new D1 table gets a backup rule with the directory tables. It also gets a place in the restore order and in the reset of the instance |
| External content is untrusted | A saved answer keeps its `untrusted` marks. The service worker never keeps or serves a file of a person (`/dl/`, `/blob/`) |
| No Cloudflare credentials | No new environment and no new workflow. Pull requests test against `wrangler dev` |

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
| Dock D1 `offline_settings` | One row (`id` 1): `offline` (`off` or `app`, default `off`) and the time of the last change. Migration `0061_offline_settings.sql`, the backup rule `copy`, and a place in the restore order after `session_settings`. A reset of the instance drops it and makes it again with `off` | 4 |
| Each device | `offline.json` (version 1, mode `0600` on Unix) in the local data folder of the app, outside the webview data stores: for each workspace, the offline state, its principal, the key of that principal and the end of the key. Also the highest time that the core saw | 4 |
| Each device | In the webview data store of a workspace with offline mode on: the service worker `/offline-sw.js` (scope `/`), and one Cache Storage cache for each build, `asterra-app:<build>`, with the files of the web app, the page and the file list | 4 |
| Each device | In the webview data store of a workspace with offline mode on: IndexedDB `asterra-offline`, store `records`, record `start`. It holds the answer of `account.whoami` and the time of the last sync, as AES-GCM ciphertext under the key of the core. The setting of the organization is not saved | 4 |
| Each device | IndexedDB `asterra-offline` (version 2), store `records`: the answers of the read operations in the list, one record for each operation and input, as AES-GCM ciphertext under the key of the core. The record name is an HMAC of the operation and the input. The record `sync` holds the state of the sync (the profile version of each mailbox, the cursor of the calendar). Store `meta`: for each saved answer, the time, the size, the family and the operation, with HMAC names for the group, the thread and the version tag. It holds no content | 5 |
| Each device | IndexedDB `asterra-offline`, store `outbox`: the encrypted items that wait for the server. With offline mode on, the records of `soldock-chat` move to this store. In a browser, and with offline mode off, `soldock-chat` does not change | 6 |
| `apps/sync-relay` `SyncGroupDO` | The padded blob, the version, the device public keys, the wrapped keys, the open join requests (5 minutes), the optional recovery record (wrapped key, authenticator secret, failed tries), the time of the last write. An alarm deletes a group after 13 months with no use | 3 |

## Threat model

- **A script attack (XSS) in one workspace** reaches the bridge of that workspace only. The commands are few,
  and put the name of the workspace in front of each notification. They return no secret, with one exception
  from phase 4: the offline key of that workspace. `workspaces()` gives that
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
- **Offline mode puts content on the device.** The saved data is mail, chat and calendar text. The key is on the
  same device. A person who can read the files of the app can read the key, and then the saved data. That person
  can read the session cookie too, as today. Thus the lock stays a privacy screen. The docs must say this.
- **A backup of the device** can hold the webview data store. It must not hold the key
  ([open question 15](#open-questions)).
- **A lost device keeps its saved data** until the end of the key, or until the app has contact with the
  server. An admin who ends the sessions of a person cannot delete the data on a device that stays offline.
  A short session limit makes that time short. Thus offline mode is off by default, and an admin decides.
- **The clock of the device** decides the end of the key. The core keeps the highest time that it saw, so a
  clock that goes back does not help. A device that is off does not count time.
- **A script attack and the offline key.** The core cannot confirm who is signed in, so it gives the key to each
  page of the saved origin while the app is not locked. A script attack in one workspace can thus call
  `offline.get` and read the saved data of that workspace. It gets no key of a different workspace.
  - While the session is live, the same script can read the same data with the session.
  - After the session ended, the script can still read the saved data until the page deletes it, or until the
    end of the key. That time is not longer than the session could last.
  - The script can set `off`, which deletes the key. The person then turns offline mode on again.
  - The script can send a later `until`, at most 30 days ahead in each call. The core cannot confirm that value.
    Thus a script that runs again and again can keep the key after the session ended
    ([open question 19](#open-questions)).
  - The script can turn offline mode on, but the web app saves data only when the admin allows offline mode.
- **A script attack and the saved app.** A script of the page can register the service worker of offline mode
  and can write to its caches. A changed file then runs at a later start, also after the fault is gone.
  - In a browser, and in the app while offline mode is not on, each start of the page removes the service
    worker of the root scope and its caches.
  - While offline mode is on, each sync examines each kept file against the hash list of the server, downloads
    a changed file again, and writes the page again. A sync runs at each start, at each `hello` of the events
    socket and after an unlock.
  - The service worker answers a file only from a complete build that has the file in its list. The script can
    write the mark and the list too, so this rule and a hash against the kept list prove nothing against it.
  - Thus a page load and a request for a file ask the network first. While the server answers, the page and
    each file come from the server, not from a cache. A browser then runs the entry script of the server, which
    removes the service worker and its caches.
  - Limits: with no network, or with no answer of the server in 3 s, the service worker gives the saved page
    and the kept files. A page and a file that a script changed can then run, in the app and in a browser. A
    changed page that the service worker gives can stop the sync. The first start with the network gives the
    page and the files of the server again, and its sync repairs the caches.
  - A second limit: when the server removed a file of an older build, an open page of that build gets the kept
    file, which a script can change. A new page load does not ask for that file.
  - The Content Security Policy of the instance stays the first defense.
- **A page keeps the key in memory after a lock**, as it keeps its session. The lock stops a page that starts
  locked. It does not take the key from a page that runs.
- **A hostile instance** serves its own web app, so it does not obey the limits of the saved data. Its service
  worker controls its own origin only. On iOS and Android, each workspace shares one webview data store, so one
  origin can use the storage that a different workspace needs. A phase 5 spike measures this.
- **A saved build can be old.** A build with a known fault runs until the first contact with the server. A start
  with the network then loads the build of the instance. An open window follows the rules for new versions, as
  a browser tab that stays open does today.

## Phases

Each phase is one pull request. Each phase works end to end without the next one.

### Phase 1: the app, workspaces, the lock and desktop notifications

> Status: **built**. The text below is the plan. [Phase 1 as built](#phase-1-as-built) records where the code
> differs from it, and [which facts a person must still confirm on a device](#not-confirmed-on-a-device).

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
- The workflow `preview-client.yaml` (`workflow_dispatch`, environment `client-release`). It signs preview
  builds for the desktop. `release-client.yaml` builds a release for the desktop, and signs test builds for
  TestFlight and an internal Android track.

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
commands in `CLAUDE.md`, and the toolchain in `docs/development.md`. [`docs/app.md`](../../docs/app.md) is the
guide for a person who uses the app: it states the limits of the lock and of the notifications.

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

### Phase 4: the app opens with no network

> Status: **built**. The text below is the plan. [Phase 4 as built](#phase-4-as-built) records where the code
> differs from it.

**Goal.** An admin allows offline mode, and a person turns it on for a workspace. Then, with no network, the app
opens that workspace, shows the person and the offline banner, and connects again by itself.

**In scope**

- Dock: the D1 table `offline_settings`, the operations `directory.get_offline_settings` and
  `directory.update_offline_settings`, and an audit line for each change.
- Dock: the capability `offline` in `/.well-known/asterra`, and the list of the paths that the Worker owns in
  `packages/contracts`.
- Bridge and Rust core: `offline.get`, `offline.set`, the key store and the event `asterra-native-lock`.
- Web app: the setting in the admin pages, next to the session settings. The choice for this device in the
  settings, only when the bridge exists.
- Web app: the service worker, the file list with its hashes, the build id, and the rules for
  [new versions](#the-saved-app) with the list of open work.
- Web app: the start with the saved answer of `account.whoami`, the offline banner, and "Not available offline".
- Shell: the "Cannot reach <workspace>" screen.

**Out of scope.** The saved data, the outbox and a browser. iOS is out of scope if its webview allows no service
worker.

**Tests**

- workerd:
  - the two operations: each person reads, and an owner changes;
  - a member, an agent, a service account and a token without each human scope cannot change the setting;
  - the default is `"off"`, and each change writes an audit line;
  - `/.well-known/asterra` has the capability `offline`;
  - a backup and a restore keep the row of `offline_settings`, and a reset of the instance removes it.
- `cargo test`:
  - `on` makes a new key, and a different principal gets a different key;
  - `closing` keeps the key, and `on` for the same principal gives the same key again;
  - `off` deletes the principal and the key;
  - `offline.get` returns the principal and the key with no argument;
  - after `until`, the state is `off` and the key does not exist, also after the clock goes back;
  - the core cuts an `until` that is more than 30 days ahead;
  - both commands refuse a locked app, a frame of a different origin and an origin that is not the saved origin;
  - the removal of a workspace deletes its choice and its key;
  - the rule that selects the "Cannot reach" screen.
- Vitest:
  - no service worker registers without the bridge, with the setting `"off"`, or with a state that is not `on`;
  - a session of a different principal sets `off`, before the page shows;
  - the sign-in page shows only after the saved data of the ended session is not there;
  - the service worker answers no path that the Worker owns, and keeps no file with a wrong hash;
  - the saved page has the response headers of the instance;
  - the version rules: a hidden window with no open work loads again, a visible window shows the notice, and a
    window with open work does not load again;
  - a start with no network uses the saved answer of `account.whoami`;
  - an ended session at the first contact deletes the saved answer;
  - a read of the setting that gives `"off"` removes the service worker and its files;
  - a start in a locked app reads no saved answer before the event `asterra-native-lock`.
- e2e against the built Worker in `wrangler dev`, with a fake bridge:
  - turn offline mode on, stop the network, load the page again, and see the banner;
  - with a saved build of a different id, a start with the network shows the build of the server.
- The pull request has a manual checklist for the five platforms.

**Docs.** This README, the root README, and the READMEs of the web app, of the dock and of identity.
`docs/self-hosting.md` gets the setting, and what stays on a device.

**Acceptance criteria**

1. With the setting `"off"`, the web app in the app registers no service worker and keeps no file.
2. In a browser, the web app registers no service worker for the app, also with the setting `"app"`.
3. An agent, a service account and a token without each human scope cannot change the setting.
4. With offline mode on and no network, a start shows the workspace with the offline banner, not the error page
   of the webview.
5. The service worker answers no request for a path that the Worker owns.
6. When the server answers, a start shows the build of the instance, also when the device has an older build.
7. A window with open work does not load again by itself.
8. After an admin sets `"off"`, the next read of the setting removes the service worker and its files.
9. If the session ended while the device had no network, the first contact shows the sign-in page.
10. After a sign-in as a different person, offline mode is off for that person, and the first key does not exist.

**Spikes**

- A service worker in each webview: `WKWebView` on iOS and macOS, WebView2, Android WebView and WebKitGTK
  ([Webviews](#webviews)).
- How the shell learns that a workspace did not load. Tauri reports the start and the end of a page load, not a
  failure.
- The version check in a hidden webview on each desktop platform.
- The key store: a file of the app, or the keystore of the operating system
  ([open question 15](#open-questions)).

### Phase 5: saved mail, chat and calendar

> Status: **built**. The text below is the plan. [Phase 5 as built](#phase-5-as-built) records where the code
> differs from it.

**Goal.** With no network, a person reads the mail, the chat and the calendar that the app saved. They also
read the docs and the sheets that they opened before.

**In scope**

- The encrypted store, the wrapper of the typed client, and the list of saved operations.
- The sync and its limits.
- The rules of [the saved data](#the-saved-data): access that ends, the end of the saved data, and each row of
  the removal table.
- The new field of `account.whoami` for the end of the session.
- A mark on each saved answer, with the time of the last sync.
- "This needs a connection" for each change with no network.

**Out of scope.** Attachments and the bytes of files, search with no network, and the outbox for new operations.

**Tests**

- workerd: `account.whoami` gives the end of the session for the idle limit and for an absolute limit. It gives
  null for a token.
- Vitest:
  - the wrapper saves only the operations in the list, and removes `signin_code`;
  - it returns a saved answer after a network failure, and never after an error answer of the server;
  - `forbidden` and `not_found` delete the record;
  - a room or a mailbox that left its list loses its saved data;
  - a saved answer of external mail keeps its `untrusted` marks;
  - each removal event deletes what its row says, also a sign-out with no network;
  - the web app sends the end of the session to the core at each sync;
  - two occurrences of one series stay two entries in the saved calendar;
  - the stored bytes hold no plain text of a message;
  - the limits, and the removal of the oldest records first;
  - a doc from the store is read-only.
- e2e: read the inbox, a room and the week of the calendar. Stop the network, load the page again, and open
  each of them and a saved thread.

**Docs.** This README, the identity README, and the data inventory and the security rules of the web README.
`docs/self-hosting.md` gets what stays on a device, and the limits of the lock.

**Acceptance criteria**

1. With no network, the inbox, a saved thread, a saved room and the week of the calendar show, each with the
   saved mark.
2. With no network, a doc that the person opened before shows, and the person cannot change it.
3. The stored bytes of a record hold no plain text of a message.
4. After a sign-out, also with no network, no record of that person stays readable.
5. After the removal of a workspace on iOS and on Android, its key does not exist.
6. With a session limit of 1 day, a start with no network after 2 days shows no saved data.
7. After an admin removes the person from a room or a mailbox, the next sync deletes its saved data.
8. Mail from outside the organization shows with the same `untrusted` marks from the store as from the server.
9. The store holds no `signin_code`.

**Spikes**

- The quota of IndexedDB in each webview, and when a webview removes data by itself. On iOS and Android, each
  workspace shares one webview data store.
- The time to encrypt and decrypt a large thread list on a phone.

### Phase 6: send later

**Goal.** With no network, a person writes a chat message, a mail and a new calendar event. The app sends each
one a single time when the network comes back.

**In scope**

- The outbox for the three operations of [the outbox](#the-outbox) table.
- The move of the records of `soldock-chat` to the outbox, in the app with offline mode on.
- The mark "Waiting" on the saved data, and a view of the outbox.
- **Retry**, **Edit** and **Discard** for a failed record.
- The session check and the version check before each send run.
- The rule for a record that waits longer than the limit.

**Out of scope**

- Changes of labels and read markers.
- Updates and deletes of calendar events, and saves of Docs and Sheets.
- Drive changes, uploads, and mail with a new file.
- A send while the app is closed.
- The chat outbox of a browser. It does not change.

**Tests**

- Vitest:
  - the order of the sends;
  - a second try uses the same key, and **Edit** uses a new key;
  - the outbox tries again only for a network error, a 5xx answer and `rate_limited`;
  - a send with no answer does not go again after 24 hours, and its **Retry** asks first and uses a new key;
  - the state `on` moves each record of `soldock-chat` to the outbox, and `soldock-chat` is then empty;
  - a record over the wait limit does not go before the person confirms it;
  - a new build reads a record with an older format version;
  - a window with no open work loads a new build before the outbox sends;
  - nothing goes after an ended session;
  - **Discard** removes the record, and the saved answers do not change;
  - the state `closing` keeps the outbox and removes the saved app, and an empty outbox sets `off`;
  - with offline mode off, a chat message uses `soldock-chat` as today.
- workerd: for each operation of the outbox, a second call with the same key makes no second item. Add the test
  only where the module has none.
- e2e: write a mail with no network, start the network, and find one message in Sent.

**Docs.** This README and the README of the web app.

**Acceptance criteria**

1. A mail that the person wrote with no network goes one time, also when the app restarts before the send.
2. A send whose answer did not arrive makes no second message at the next try.
3. A failed record stays visible until the person acts on it.
4. A change that is not in the table shows "This needs a connection", and the outbox does not keep it.
5. After a sign-in as a different person, the outbox sends no record of the first person.
6. When the version check finds a new build and the window has no open work, the new build sends the outbox.

**Spikes**

- The edit of a failed mail in the composer.

## Open questions

These need a decision from the maintainer.

**Questions of phase 1.** Phase 1 is built. [Phase 1 as built](#phase-1-as-built) records the answer that the
code uses for each question. A question with no decision blocks the first public release, not the code.
Question 2 needs a decision before the first upload to a store: a store does not let an app change its id.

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
   - Decided: the update host (`ASTERRA_UPDATE_URL`) is `https://asterra.org`. The app keeps the host of its
     build, so the host does not change after the first public file.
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

**Questions that block phase 4**

13. **The setting.** Is one value for the organization sufficient? Or does an admin need a rule for each group
    of people?
14. **iOS.** If `WKWebView` allows no service worker for the host of a workspace, does phase 4 ship without
    iOS? A different start path needs its own spike.
15. **The key store.** A file in the data folder of the app, or the keystore of the operating system? The file
    is simple and the same on each platform. The keystore is safer, and needs a new crate and native code. In
    each case, a backup of the device must not hold the key.
19. **The end of the key.** The page sends `until`, and the core cannot confirm it. Does the dock sign the end of
    the session, so that the core accepts only a signed value? That needs a signing key of the instance. The app
    gets the public key from `/.well-known/asterra` when it saves the workspace.

The pull request of phase 4 did not confirm its spikes on devices. These facts need the manual checklist of that
pull request on each platform:

- A service worker in each webview ([Webviews](#webviews)): `WKWebView` on iOS and macOS, WebView2, Android
  WebView and WebKitGTK. Question 14 is still open.
- The "Cannot reach" rule, and the version check in a hidden webview on each desktop platform.
- The key store is a file (question 15). The app does not yet keep the file out of a backup of the device.

**Questions that block phase 5**

16. **The limits of the sync.** A proposal:
    - 30 days of mail, and at most 500 threads for each mailbox;
    - the last 100 messages of the 20 newest rooms;
    - the calendar from 4 weeks back to 12 weeks ahead;
    - 200 MB in total.

    Phase 5 uses the proposal as the values of the first version (`OFFLINE_LIMITS` in
    [`limits.ts`](../web/src/offline/limits.ts)). The decision is still open.

**Questions that block phase 6**

17. **The outbox and the session.** Today the end of a session deletes the chat messages that wait. Does the
    outbox keep its records for the same person until the next sign-in? Which is the longest wait of a record
    that goes with no new confirmation? A proposal: 7 days. The end of the key deletes the outbox too, also in
    the state `closing`. Is that correct, or does a record that waits keep the key until the person decides?
18. **Sign-out.** Does a sign-out with records that wait ask the person first?

## Later layers

- Sign-in through the system browser with OAuth and PKCE, and then passkeys.
- Mail notifications through the same push paths.
- Discovery by email address with a TXT record such as `_asterra.example.com`. It needs a DNS-over-HTTPS service,
  which is a new external dependency, and a confirm step before any request to the host.
- iCloud Keychain and Block Store for a join secret.
- APNs without FCM, and UnifiedPush for Android without Google Play services.
- CalDAV in the calendar module, for the calendar apps of each platform.
- More of offline mode: files of Drive that the person marks "Available offline", mail with a new file, and
  updates of calendar events with a conflict screen.
- Changes of labels and read markers with no network. They need a condition on the server, so that a late change
  does not apply to newer messages.
- Edits of Docs and Sheets with no network. They need the sync of [`collab`](../dock/src/collab/README.md). That
  sync does not exist yet.
- Offline mode in a browser, as an installed web app.

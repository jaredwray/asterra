# `client`: the Asterra app for desktop, iOS and Android

> Status: **planned**. Nothing in this directory exists yet. This README is the plan for three pull requests.
> Each pull request makes its part of this README the contract of the code, and changes the status. Each item
> marked **(spike)** is a fact that the pull request of its phase must confirm before it builds on it.

## Goal

A person installs one Asterra app on a computer or a phone, and uses it with each Asterra workspace that they
are a member of.

- Save more than one workspace, for example `work.asterra.org` and `work.wingswap.com`, and move between them.
- Use the same app on macOS, Windows, Linux, iOS and Android.
- Lock the app with Face ID, Touch ID, a fingerprint or Windows Hello.
- Get native notifications on the lock screen of a phone and on the desktop.
- Keep the same list of workspaces on each device, with no account and no sign-in data on a server.

The app replaces the plan to support Apple Mail, Outlook and the other native mail and calendar clients. Those
clients need IMAP, SMTP, Exchange ActiveSync or CalDAV. CalDAV stays a possible later layer of the
[`calendar`](../dock/src/calendar/README.md) module, because it is plain HTTPS on the dock host.

## Decisions

| Topic | Decision |
| --- | --- |
| Framework | Tauri 2. One project builds the desktop apps and the iOS and Android apps |
| What the app shows | A thin shell. Each workspace loads its own dock origin in a webview, so each instance serves the version of the web app that matches its API |
| Sign-in | The existing password and two-step verification, in the webview of the workspace. The app never reads, stores or syncs a session, a token or a password |
| Sync | Only the list of workspaces. The list is encrypted on the device. The sync server sees no hostname and no identity |
| Push | Mobile push goes through a push relay that the Asterra project runs. The instance sends the same encrypted Web Push that it sends to a browser today. An admin must allow the relay |
| Desktop notifications | The web app in the app receives a device event on its events socket and asks the app to show a native notification |
| Relays | Two separate Workers on their own hosts, as [`apps/website`](../website/README.md) is: `apps/push-relay` and `apps/sync-relay`. They are not part of an instance |
| Not in scope | Passkeys, sign-in through the system browser, IMAP, SMTP, Exchange ActiveSync, CalDAV, mail notifications, an asterra.org account |

## Architecture

### Layout

| Path | What | Phase |
| --- | --- | --- |
| `apps/client/src-tauri/` | The Rust core: the workspace store, the bridge, the lock, the tray, push keys, sync crypto. Also the capability files and the generated `gen/apple` and `gen/android` projects, which the repository keeps | 1 |
| `apps/client/shell/` | The bundled UI of the app (Vite, TypeScript, `@asterra/ui`): the list of workspaces, Add, Settings and the lock screen | 1 |
| `apps/client/native/ios-nse/` | The iOS Notification Service Extension (Swift). It decrypts a push and shows it | 2 |
| `apps/client/native/android-push/` | The Android messaging service (Kotlin). It decrypts a push and shows it | 2 |
| `apps/push-relay/` | A stateless Worker that forwards encrypted Web Push to Firebase Cloud Messaging (FCM) | 2 |
| `apps/sync-relay/` | A Worker with one `SyncGroupDO` for each sync group. It keeps the encrypted list | 3 |
| `fixtures/client/` | Test vectors for each language: RFC 8291, sealed endpoints, sync blobs | 2, 3 |

The two relays are separate Workers so that they share no host, log, secret or rate limit. Then the push relay
and the sync relay cannot link a phone to a sync group. The push relay keeps the FCM credentials. The sync relay
keeps only ciphertext.

### Trust boundaries

| Party | Trusted for | Not trusted for |
| --- | --- | --- |
| The shell (`tauri://`) | All local commands | n/a |
| The origin of a workspace (a remote webview) | Its own session, and the bridge for its own workspace | The other workspaces, the list, the lock, the sync keys |
| The push relay, Google and Apple | Delivery | Content. They see the FCM token, the VAPID key, the time and the size of a push |
| The sync relay | Delivery and order | Content, the device list, the age of a blob |
| A hostname from sync or from discovery | Nothing, until the person confirms it on that device | n/a |

### The bridge

The bridge is the set of native commands that the web app of a workspace can call. The Rust core enforces these
rules for each call. The capability files alone are not enough.

1. Find the saved workspace from the label of the calling webview. Never take a workspace id from the arguments.
2. Refuse the call when the current URL of the webview does not have exactly the origin of that workspace.
3. Cancel a navigation to a different origin, and open the URL in the system browser.
4. Give each workspace its own webview data store where the platform allows it. Then the removal of a workspace
   deletes its session cookie.

| Command | Phase | What it does |
| --- | --- | --- |
| `info()` | 1 | The app version and the platform |
| `setBadge(count)` | 1 | The unread count on the app icon |
| `notify({ tag, title, body, path, silent })` | 2 | A native notification on the desktop. A click opens `path` in this workspace |
| `push.subscribe(vapidPublicKey)` | 2 | Makes the push keys for this workspace, and returns `{ endpoint, keys }` |
| `push.unsubscribe()` | 2 | Deletes the push keys of this workspace |

The web app calls `chat.subscribe_push` itself, with its own session cookie and `expected_principal_id`. The Rust
core never reads the cookie and never calls an authenticated API. The app injects no script that calls the API.

### `/.well-known/asterra`

A public document on the dock host. The app reads it to check that a host is an Asterra instance.

```json
{ "product": "asterra", "host": "work.example.com", "api": 1, "capabilities": ["native-bridge-1"] }
```

- It has `access-control-allow-origin: *`, a short cache time, no authentication and no cookie.
- It gives capability flags, not the exact version, so that a stranger cannot find old instances by version.
- It gives no name and no logo. The organization has no such setting today, and a phishing host could copy them.
  The app shows the hostname, `/icon-192.png` and a nickname that the person sets on the device.
- The Rust core reads it with no cookie, follows at most one 308 redirect of an alias host, and saves `host` from
  the body as the origin of the workspace.
- It is protocol metadata, as the `/.well-known/oauth-*` documents are. It is not an operation and has no MCP
  tool. Its zod schema is in `packages/contracts`, so the dock and the shell use the same schema.

### Mobile push

```
web app ──bridge──▶ native: make P-256 keys + auth secret + kid ─▶ FCM token
native ──POST /v1/seal {token, vapid, kid}──▶ push relay ─▶ https://push.asterra.org/v1/<sealed>
web app ──chat.subscribe_push {endpoint, keys}──▶ dock (as for a browser)
dock ──RFC 8291 Web Push + VAPID──▶ push relay ──FCM HTTP v1──▶ phone ─▶ NSE / service decrypts and shows
```

1. The web app sees the bridge and calls `push.subscribe` with the VAPID public key of the workspace.
2. Native code makes a P-256 key pair, a 16-byte auth secret and a random key id (`kid`) for this workspace.
   - iOS: the Keychain, in an access group that the extension shares, `AfterFirstUnlockThisDeviceOnly`, not
     synchronizable.
   - Android: wrapped with a Keystore key.
3. Native code gets the FCM token, and sends `{ token, vapid, kid }` to `POST /v1/seal` of the relay.
4. The relay returns `https://push.asterra.org/v1/<sealed>`. `<sealed>` is the token, the VAPID key and the
   `kid`, encrypted with a key that only the relay has. Each seal derives its own key with HKDF and a random salt,
   and carries the id of the relay key, so the relay key can rotate.
5. The web app calls `chat.subscribe_push`. The dock sends normal Web Push, as it does to a browser
   ([`push.ts`](../dock/src/chat/push.ts)).
6. The relay does these checks in this order, then sends FCM HTTP v1 with the data `{ k: kid, c: ciphertext }`.
   For iOS it adds an alert with placeholder text and `mutable-content: 1`.
   1. It can open `<sealed>`, so the relay key id is known.
   2. The JWT `aud` is the origin of the relay, and `exp` is not more than 24 hours ahead.
   3. The ES256 signature is correct for the key `k`.
   4. `k` is the VAPID key in `<sealed>`.
   5. The rate limits for the VAPID key and for the token are not exceeded.
7. The relay answers as follows. The dock already removes a subscription for 401, 403, 404 and 410
   ([`push.ts`](../dock/src/chat/push.ts)), so the device makes a new one at its next start.

   | Case | Answer |
   | --- | --- |
   | FCM says `UNREGISTERED`, or the relay key id is not known | 410 |
   | The VAPID key is not the sealed key | 403 |
   | The JWT is expired or has a wrong `aud` | 401 |
   | FCM is over its quota or fails | 429 or 503, and the dock tries again |

8. The iOS extension or the Android service finds the keys by `kid`, decrypts the push, and shows it.

**Content of a notification.** The extension has no credential and must not get one, so it cannot read the
message from the workspace. Today a push holds only the location of the message
([`web-push.ts`](../dock/src/chat/web-push.ts)). Phase 2 adds optional fields to the encrypted payload: `title`
(the sender or the room), `body` (at most 140 characters), and the title of a calendar reminder. A new setting
of the organization controls them: `content: "location" | "preview"`. The default is `"location"`, which is
the behavior of today. The relay and Google cannot read a preview, because the push is encrypted to the device.
Without a preview, the notification shows "<nickname>: New chat message".

**Consent of the admin.** Without a rule, one member could send the push metadata of the organization through
asterra.org and Google. So `chat.update_push_settings` gets `relay_hosts` (at most 4, empty by default), and
`chat.subscribe_push` refuses an endpoint on a known relay host that the admin did not allow.

### Desktop notifications

A desktop webview has no Web Push. A hidden webview is also not a "sound listener", so today the server sends it
nothing ([`principal.ts`](../dock/src/identity/principal.ts), `soundListeners`).

- `chat.subscribe_push` gets a second transport: `{ transport: "socket", expected_principal_id }`.
- `PrincipalDO` keeps the device row with the kind `socket`, bound to the same credential.
- For such a row, the push queue consumer sends the event `chat.device_push`, with the same payload as Web Push,
  to the events sockets of that credential. Thus the same checks apply: the levels, the quiet hours, the read
  state and `viewsRoom`.
- The web app in the hidden webview gets the event, reads the sender and the text with its own session, and
  calls `notify()`.
- An events socket lives at most 60 minutes. The web app connects again when it closes, also after close code
  4002, with a backoff. Each workspace uses one of the 20 events sockets of the principal
  ([`events.ts`](../../packages/contracts/src/events.ts)).
- Rejected: a socket in the Rust core, because it needs the session cookie outside the webview.

### Device sync

The sync relay keeps one encrypted blob for each sync group. A group is the set of devices of one person. The
server knows no person, no email and no hostname.

**Content of the blob**

```json
{
  "v": 7,
  "devices": [{ "id": "d1", "sign": "<ed25519>", "wrap": "<x25519>", "name": "MacBook" }],
  "workspaces": [
    { "host": "work.asterra.org",  "order": 0, "counter": 3 },
    { "host": "old.example.com",   "removed": true, "counter": 5 }
  ]
}
```

- The list of devices in the blob is the true list. A device wraps the content key only to the devices in that
  list. The server copy of the device keys is only for the signatures of requests. Then a hostile server cannot
  add its own key at the next rotation.
- Each entry has a counter, not a clock time. A merge keeps the entry with the higher counter, and a removal
  wins a tie. A removal marker expires after 13 months.
- Names and icons of workspaces are not in the blob. Nicknames can be added later.

**Crypto.** All crypto is in the Rust core.

- HPKE (X25519, HKDF-SHA256, ChaCha20-Poly1305) wraps the content key to each device.
- Ed25519 signs each request: the method, the path, the hash of the body, the time and a nonce.
- The blob is ChaCha20-Poly1305 with the group id and the version as associated data. It is padded to fixed
  sizes, so that its size does not show the number of workspaces.
- A write is compare-and-swap on the version. A device that loses the race reads the blob, merges and writes again.
- Each device keeps the highest version that it read, and refuses an older blob.

**Add a device**

1. The new device shows a QR code with only its public keys. On a desktop it also shows a text code to paste.
2. A device of the group scans or pastes the code, shows the name of the new device, and the person confirms.
3. The device of the group adds the new device to the list in the blob, wraps the content key to it, and writes.

Nothing in the QR code is secret, so a photo of it is of no use to an attacker. There is no join request and no
short matching code, because a hostile server can guess a short code.

**Remove a device.** Any device of the group removes it from the list, makes a new content key, encrypts the
blob again, and wraps the new key to the other devices. The removed device cannot read the next version.

**Recovery (optional).** A person who loses each device can set up recovery before that: 24 words, and an
authenticator app.

- The words wrap the content key. The server keeps that copy, and gives it only after a correct authenticator
  code, with a limit on failed tries.
- After a recovery, each device of the group gets a notice, and the app makes new words.
- The words and the server together can open the list. The server holds the authenticator secret, so the
  authenticator stops a stranger, not the server.
- Without recovery, a person who loses each device adds the workspaces again.

**A synced workspace.** It shows "Added from another device", with the full hostname. The app sends no request
to the host before the person taps it on that device. A request would show the IP address of the person to a
host that they did not choose.

**Not in phase 3.** iCloud Keychain and Android Block Store. A shared identity in iCloud Keychain makes several
devices one device, so the removal of one device fails. A later layer can sync a join secret that each device
uses to enrol its own keys.

### Discovery by email address

The person types an address, for example `jared@wingswap.com`. The app looks for the dock host:

1. The TXT record `_asterra.wingswap.com`, through DNS over HTTPS.
2. `https://wingswap.com/.well-known/asterra`.

The result is a suggestion. The person confirms the hostname before the app connects to it, and the app never
fills in a password. The owner of the DNS or of the website of a mail domain is not always the admin of the
workspace.

## Golden rules

| Rule | How the plan fits it |
| --- | --- |
| Cloudflare only, one origin | The instance does not change. It still sends only outbound Web Push. The relays are Workers that the Asterra project runs, outside an instance, as `apps/website` is. **Exception:** the push relay calls FCM, and FCM calls APNs. An admin must allow it for each organization |
| Parity | No new operations and no new MCP tools. `chat.get_push_settings` and `chat.update_push_settings` get fields. `chat.subscribe_push` gets the `socket` transport. All three are only for people, and agents do not see them today. New event `chat.device_push`. `/.well-known/asterra` is metadata. The relay APIs are not capabilities of the product, so they are not in `packages/contracts` |
| Partition by owner | A socket device row is in `PrincipalDO`. Sync state is in one Durable Object for each group, with no D1 |
| Permissive licenses | `tools/licenses/check.ts` gets a cargo pass. Gradle and SwiftPM dependencies are in a reviewed list, `apps/client/THIRD_PARTY.md`, that a test checks. See [Open questions](#open-questions) |
| External content is untrusted | `/.well-known` answers, sync entries, discovery results and decrypted push fields are plain text with a length limit, never HTML. A deep link path must match the patterns of `apps/web/public/chat-push.js` |
| No Cloudflare credentials, deploy from `main` | New environments `relays` and `client-release`, for `main` only. New workflows follow the [workflow rules](../../docs/self-hosting.md#workflow-rules). Pull requests build unsigned apps |
| Design changes update the READMEs | Each phase updates the READMEs in its list |

## Data inventory

| Where | State | Phase |
| --- | --- | --- |
| Each device | The list of workspaces and nicknames, the webview data store of each workspace (the session cookie), the lock setting | 1 |
| Each device | The push keys of each workspace | 2 |
| Dock D1 `chat_push_settings` | New columns `relay_hosts` and `content` (a migration) | 2 |
| Dock `PrincipalDO` `chat_push_devices` | New column `kind` (`web_push` or `socket`) | 2 |
| `apps/push-relay` | No stored state. Secrets: `SEAL_KEYS` (key id to key) and the FCM service account. Rate limit bindings. No log of endpoints or tokens | 2 |
| Each device | The device keys of sync, and the highest version that it read | 3 |
| `apps/sync-relay` `SyncGroupDO` | The padded blob, the version, the device public keys, the wrapped keys, the optional recovery record (wrapped key, authenticator secret, failed tries), the time of the last write. An alarm deletes a group after 13 months with no use | 3 |

## Threat model

- **A script attack (XSS) in one workspace** reaches the bridge of that workspace only. The commands are few and
  return no secret.
- **A hostile host** gets a confirm tap, the full hostname, and no request before the tap.
- **A breach of the push relay** gives metadata, and lets the attacker drop or send again old ciphertext. It
  gives no content, and the attacker cannot make a notification that the phone accepts.
- **A hostile instance** can push only to the devices that subscribed to it, because the sealed endpoint holds
  its VAPID key.
- **A breach of the sync relay** gives ciphertext and the size of each group. It can show an old blob to a new
  device, or show different blobs to different devices. A device that read a version refuses older ones.
- **The app lock** is a privacy screen. It does not encrypt the session cookie in the webview store. The docs
  must say this.
- **"No identity"** has limits. Cloudflare sees IP addresses, and the group id is a stable pseudonym. The relays
  do not log addresses, but the docs must not promise more than that.
- **An iOS extension cannot hide a notification.** If decryption fails, for example before the first unlock after
  a restart, the placeholder text shows. Android does not deliver to an app that the person stopped by force,
  and some battery savers stop delivery. The docs must say this.

## Phases

Each phase is one pull request. Each phase works end to end without the next one.

### Phase 1: the app, workspaces, the lock and the tray

**Goal.** A person adds two workspaces, signs in to each, moves between them, and locks the app with biometrics.

**In scope**

- `apps/client` for macOS, Windows, Linux, iOS and Android.
- The shell: the list, Add by hostname, change the order, a nickname, and Remove, which deletes the data of the
  workspace.
- The check of a host with `/.well-known/asterra`.
- The bridge with `info` and `setBadge`, and the navigation rules.
- The lock: Face ID and Touch ID through the Tauri biometric plugin on iOS and Android, and
  `tauri-plugin-biometry` (community) for Touch ID on macOS and Windows Hello. It asks at start and after a
  time in the background, and covers the snapshot in the app switcher. No lock on Linux.
- On the desktop: a tray icon, close to the tray, and start at sign-in.

**Out of scope.** Notifications, sync, discovery, store releases (unsigned builds only), passkeys.

**Dock and web app**

- The route `GET /.well-known/asterra`, with its schema in `packages/contracts`.
- `apps/web/src/lib/pageTitle.ts` calls `setBadge` when the bridge exists.

**Tests**

- workerd: the shape and the headers of `/.well-known/asterra`, and the 308 of an alias host.
- `cargo test`: the origin and label checks, the canonical host, the workspace store.
- Vitest: the shell.
- The pull request has a manual checklist for the five platforms.

**CI**

- `pnpm verify` adds the lint, types, tests and build of the shell, and the cargo license pass.
- A new `client` job on Ubuntu runs `cargo fmt --check`, `cargo clippy` and `cargo test --locked` when
  `apps/client/**` changes.
- macOS, iOS and Android build jobs run when `apps/client/**` changes, and each night on `main`.

**Docs.** This README, the READMEs of the dock and the web app, the repository map and the commands in
`CLAUDE.md`, and the toolchain in `docs/development.md`.

**Acceptance criteria**

1. `GET /.well-known/asterra` returns the schema with no authentication and no cookie.
2. The app does not save a host that has no `/.well-known/asterra`.
3. The app saves an alias host as its canonical host.
4. A bridge call fails when the origin of the webview is not the saved origin of that workspace.
5. A link to a different origin opens in the system browser.
6. After the removal of a workspace, the same host asks for sign-in again.
7. Two workspaces keep separate sessions.
8. With the lock on, no content of a workspace shows before the person authenticates.

**Spikes**

- IPC from a remote origin under the CSP of the dock (`connect-src 'self'` in `apps/web/public/_headers`). Tauri
  must use its postMessage path.
- Capabilities that the app adds at runtime for hosts that the person adds.
- A separate webview data store for each workspace on each platform.
- Session cookies that stay after a restart in WKWebView and in Android WebView.
- The quality and the license of `tauri-plugin-biometry`.
- The mobile UX for more than one webview.
- Cargo, Gradle and SwiftPM under Safe Chain (see [Open questions](#open-questions)).

### Phase 2: notifications

**Goal.** Notifications on the lock screen of a phone and on the desktop, with a link to the message, for each
workspace whose admin allows it.

**In scope**

- `apps/push-relay`: seal, delivery, the FCM client, rate limits.
- The iOS extension and the Android service, with RFC 8291 decryption.
- The bridge commands `push.subscribe`, `push.unsubscribe` and `notify`.
- A native branch in `apps/web/src/lib/chatPush.ts` (today `supportsPush()` needs a service worker), and the
  settings UI.
- Dock: `relay_hosts`, `content`, the `socket` transport, the event `chat.device_push`, the preview fields, and
  Admin › Chat.
- The flags `native-push-1` and `push_relays` in `/.well-known/asterra`.
- The workflow `deploy-push-relay.yaml`.
- The workflow `release-client.yaml` (`workflow_dispatch`, environment `client-release`), because real push needs
  signed builds with entitlements.

**Out of scope.** APNs without FCM, UnifiedPush, mail notifications, sync.

**Tests**

- workerd, relay (FCM is a stub):
  - a VAPID key that is not the sealed key gives 403;
  - a wrong `aud` or an expired JWT gives 401;
  - `UNREGISTERED` and an unknown relay key id give 410;
  - the rate limits;
  - a seal and an open give the same values.
- workerd, dock:
  - a relay host that the admin did not allow is refused;
  - delivery to a `socket` device obeys the levels, the quiet hours and `viewsRoom`;
  - sign-out stops delivery;
  - no preview fields when `content` is `location`.
- Vectors in `fixtures/client/`: RFC 8291 Appendix A, and a ciphertext from `encryptPush` of the dock that
  XCTest and JUnit decrypt.
- e2e: Playwright with a fake bridge shows that the native branch calls `chat.subscribe_push`.
- A live smoke test of the relay runs only in the deploy workflow.

**Docs.** `docs/self-hosting.md` › Web Push (the relay, what leaves Cloudflare, consent), the chat README (the
payload, the transport, the data inventory), the README of `apps/push-relay`, and a privacy note.

**Acceptance criteria**

1. The relay refuses a push to a sealed endpoint with a different VAPID key, and sends nothing to FCM.
2. After a rotation of the VAPID keys, the old endpoint answers 403, and the app subscribes again at its next
   start.
3. With `relay_hosts` empty, the subscription of a relay endpoint fails.
4. With the app closed, a mention shows a notification, and a tap opens the message in the correct workspace.
5. On the desktop with the window hidden, a message shows one native notification.
6. On the desktop with the room open, a message shows no notification.
7. The relay stores nothing.

**Spikes**

- An FCM plugin (`tauri-plugin-push-notifications`, `tauri-plugin-mobile-push`, `tauri-plugin-fcm`), or our own
  small Swift and Kotlin code.
- The extension target in the generated Xcode project of Tauri: regeneration, the shared Keychain group,
  signing. This is the highest risk of the plan.
- The check of an FCM token at seal time with `validate_only`.
- Timers and sockets of a hidden webview on macOS and Windows.
- Sessions last 30 days with no renewal (`SESSION_TTL_SECONDS` in `apps/dock/src/identity/store.ts`), and a
  push device is bound to the credential that registered it. So native push stops 30 days after sign-in. Decide
  in this phase: show "Sign in again to keep notifications", or renew sessions in a separate identity change.

### Phase 3: device sync and discovery

**Goal.** The list of workspaces is the same on each device of a person. An email address finds a workspace.

**In scope**

- `apps/sync-relay` and the sync code in the Rust core.
- Add a device, remove a device, optional recovery, and the "Added from another device" state.
- Discovery by email address.
- The workflow `deploy-sync-relay.yaml`.

**Out of scope.** iCloud Keychain, Block Store, an account, sync of nicknames.

**Dock.** Docs only: how an operator adds the TXT record `_asterra.<domain>`.

**Tests**

- workerd, `SyncGroupDO`: a compare-and-swap conflict, the refusal of a signature of a removed device, the
  refusal of a replayed request, recovery lockout, the size and device limits, the expiry alarm.
- `cargo test`: the merge rules (the order of merges and a repeated merge give the same result, a removal wins a
  tie), the refusal of an older blob, the device list in the ciphertext, the padding sizes, the vectors in
  `fixtures/client/`.
- Integration: two simulated devices against the Worker in `wrangler dev`.

**Acceptance criteria**

1. The server never receives a hostname in plain text. A test checks the stored bytes and the fixed sizes.
2. A device refuses a blob with a lower version than the version that it read.
3. A removed device cannot read the next version.
4. A key that is in the server copy of the device keys, but not in the encrypted list, gets no wrapped key.
5. The app sends no request to a synced host before the tap.
6. Discovery never adds a workspace without a tap.

**Spikes**

- The camera for the QR code on a desktop, and the text code.
- The DNS-over-HTTPS service.
- Abuse limits for the creation of groups.

## Open questions

These need a decision from the maintainer. Questions 1 to 3 block phase 1.

1. **Safe Chain.** Cargo, Gradle, SwiftPM and CocoaPods have no Safe Chain shim, and `AGENTS.md` forbids a
   package manager without one. Who can build the app, and with which supply chain control (`--locked`,
   `cargo-deny` or `cargo-vet`)?
2. **Store accounts and app ids.** Which legal entity owns the Apple Developer and Google Play accounts? Which
   bundle id, for example `org.asterra.app`? An app id does not change later, and the Keychain group and FCM
   depend on it.
3. **Licenses.** The Firebase SDKs are Apache-2.0, but Android pulls in Google Play services, which is not open
   source. A Linux AppImage bundles WebKitGTK (LGPL). Accept, or ship `.deb` and `.rpm` only? The licenses of
   `tauri-plugin-biometry` and of the FCM plugin are not verified.
4. **Firebase.** Which Google account owns the Firebase project? Is F-Droid a goal?
5. **Hostnames.** `push.asterra.org` and `sync.asterra.org`? A development pair of relays needs its own Firebase
   project and app id.
6. **Signing secrets.** The Apple certificate and App Store Connect key, the Android keystore, Windows code
   signing, macOS notarization, and the Tauri updater key. Is desktop auto-update in scope, and in which phase?
7. **Privacy.** A privacy policy for the relays: what Google and Apple see, retention, and an abuse contact.
8. **Apple guideline 4.2.** Apple can refuse an app that is only a website. Is a review workspace with a demo
   account available?
9. **Session lifetime** for the app (see the phase 2 spikes).
10. **Previews.** The default of `content`, and whether `"preview"` also applies to browser push.
11. **Linux lock.** A passphrase, or no lock?
12. **Cost.** Is the push relay free for each self-hosted instance with no end? Which quota for each VAPID key?

## Later layers

- Sign-in through the system browser with OAuth and PKCE, and then passkeys.
- Mail notifications through the same push path.
- iCloud Keychain and Block Store for a join secret.
- APNs without FCM, and UnifiedPush for Android without Google Play services.
- CalDAV in the calendar module, for the calendar apps of each platform.

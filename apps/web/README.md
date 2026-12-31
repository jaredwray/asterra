# `web` — the SPA

> Status: **started**. Mail, Drive, Docs, Sheets, Chat, Calendar, Meet, admin, settings and the OAuth approval page exist.

The web app is a React 19 single-page app that Vite builds. The `dock` Worker serves the build
(`dist/`) as static assets on the dock host. The app makes each call through the typed client from
[`packages/contracts`](../../packages/contracts/), so the UI uses the same operations as REST and
MCP clients. The app has no UI-only path.

## What exists

- **Sign-in.** The person enters their Asterra address and their password
  (`autocomplete="username"` and `"current-password"`, so a password manager can fill them).
  `POST /auth/session` sets an HttpOnly session cookie.
  - When the person has two-step verification, the server answers `totp_required`. For a person with a passkey, the
    second step asks for the passkey first, and the dialog of the browser opens with no click. **Use a code from your
    authenticator app** closes the dialog and shows the code step. A new try gets a new challenge.
  - The code step asks for the 6 digits from the authenticator app (`autocomplete="one-time-code"`, numeric
    keypad). The page then sends the password again with the code. The password stays only in the memory of the page.
    A person without a passkey gets this step at once. So does each person in the Asterra app or in a browser without
    WebAuthn. "Use a different account" goes back to step 1 and clears the password.
  - **Sign in with a passkey or security key** needs no address, no password and no code. The browser shows the
    passkeys of the host ([`src/lib/passkeys.ts`](src/lib/passkeys.ts)). The button does not show in a browser without WebAuthn or in the
    Asterra app.
  - Each refusal shows the same message from the server, also during a lock after 10 failed attempts.
  - Agents have no password, so they cannot sign in to the UI. Each 401 from an operation
    shows the sign-in page again.
  - The page is one card on the surface: the mark of Asterra, the title, the host of the instance and
    one line of text, then the fields and an ink button with the full width. An error shows in a box with a red tint,
    above the button. Setup and the invite page use the same card.
  - The host of the instance (`window.location.host`) shows under the title and in the title of the tab. A
    person can compare it with the address bar, and a scanner that looks for phishing finds the name of
    the site on its sign-in page.
- **Invite page** (`/invite#sdi_…`, [`InvitePage.tsx`](src/features/auth/InvitePage.tsx)). An owner or an
  admin sends this link to a new person in place of a first password.
  - `App` shows the page before the boot decides, also while somebody is signed in. Then a notice says that
    the person of the link signs in in place of that account.
  - The page reads the secret from the fragment and sends it in the body of `POST /auth/invite/check`. It
    shows the address of the account. The person types a new password two times
    (`autocomplete="new-password"`, with a hidden `username` field that holds the address, for a password
    manager). `POST /auth/invite/accept` sets the password and the session cookie.
  - The page then shows **Protect your account**: **Add passkey**, **Add security key** and **Set up two-step
    verification**. Each step is optional, and uses the password that the person just typed. **Continue to Asterra**
    opens the app.
  - After the sign-in, the address bar and the history no longer hold the link (`history.replaceState`). After
    **Continue to Asterra**, the page shows the boot state until a new load, without the setup check, gives the new identity. Only the
    newest load of `App` shows its answer, so a load from before the sign-in cannot show the person from
    before.
  - A link that does not work shows "This invite link does not work", with **Go to sign-in**.
  - A second link in the same tab changes only the fragment, so the page starts the form again on
    `hashchange`.
- **Boot.** The app calls `GET /auth/setup` before `account.whoami`.
  An empty directory or a valid `SETUP_TOKEN` shows setup, even with an old session or schema.
  Otherwise, the session decides between the app and the sign-in page.
  - After a deploy, an open tab can run an older SPA than the Worker. If the setup status then has
    an unknown shape, the boot error tells the person to reload.
  - "Try again" on the boot error reloads the page, so the tab gets the current SPA.
  - Drive, Chat, Docs, Sheets, Admin, Settings and the OAuth approval page are separate chunks
    ([`lazyPage.tsx`](src/lib/lazyPage.tsx)). A deploy removes the chunks of the previous build. So
    an open tab of that build cannot load these pages, and the server sends index.html in place of
    the chunk.
  - When a page chunk does not load, the page reads `/` from the server
    ([`newVersion.ts`](src/lib/newVersion.ts)). If index.html names a different entry script, a new
    version is available, and the page reloads one time. The reload gets the new version, so the
    page cannot reload again in a loop.
  - The reload starts only while the page of the chunk shows. A person who goes to a different page
    before the check ends stays there, so a draft is not lost. The reload starts when the page shows
    again.
  - If the server serves the same version, or the request fails, the page does not reload. It asks
    the person to reload. The rest of the app continues to work. The composer of Mail does not
    reload by itself, because a reload loses the draft.
- **Setup.** The page first asks for the setup token. The server verifies it without a new session.
  - Only a correct token reveals two choices: setup without a reset, or a fresh start.
  - If the directory already has accounts, the first choice is **Continue with the existing accounts**.
    It opens the app with the current session, or shows the sign-in page. A notice says that the page
    shows until the operator deletes the `SETUP_TOKEN` secret.
  - If the server cannot read the directory, for example with an old schema, the page offers both usual choices.
    The buttons have a separate group with a 12 px gap.
  - A fresh start asks for new owner details, then shows a confirmation with Cancel first.
    It deletes all directory accounts, addresses, tokens, sessions, and passwords.
    Old mail stays in storage. New accounts cannot access it.
  - The reset and new owner share one transaction. A failure leaves the old directory intact.
  - After setup or sign-in, the app opens without another setup prompt. A reload shows setup until the operator deletes the token.
  - While the `SETUP_TOKEN` secret is missing or too short, the page shows how to set it, and a
    "Check again" button.
  - After token verification, the owner form takes the name, email domain, mailbox name, and a
    password, typed two times (at least 12 characters).
    The address suffix follows the domain field. Setup saves the domain and owner together.
    The owner signs in with the full mailbox address and the password.
    The form explains that DNS and Cloudflare email need separate configuration.
  - `POST /auth/setup` creates the owner and signs the owner in. Setup creates no API token.
  - Then the page shows a reminder to delete the `SETUP_TOKEN` secret, and an optional step for two-step
    verification: the same panel as in Settings, and
    **Skip for now**. If the setup session failed, the panel shows the error, and the owner can skip.
  - If accounts appear during setup without a reset (`409`), the page explains how to return and select **Start fresh**.
- **Shell.** Each signed-in page has a rail at the left. The page of the route fills the other space.
  - Each signed-in tab shares one principal socket between its pages. The title shows the unread message count for Chat.
  - An installed app shows that count on its icon when the device supports app badges.
    An open tab updates the badge even during quiet hours. A closed app gets the current count with its next push or when it opens.
  - In **Settings › Notifications**, **Chat notifications** sets the default level, sound and daily quiet hours for the account.
    Select the start, the end and the time zone. Equal times keep notifications quiet all day.
  - **Turn on device notifications** asks for browser permission on this device.
    A click on a notification opens the message or the reply in its thread.
    The notification keeps message text off the lock screen.
  - **In the Asterra app** ([`apps/client`](../client/README.md)), the page finds the native bridge
    (`window.__ASTERRA_NATIVE__`, [`nativeBridge.ts`](src/lib/nativeBridge.ts)). Without the bridge, the page
    does not change.
    - The page sends the unread count of Chat to the bridge, and the app shows it on its icon.
    - On the desktop, the page subscribes the socket transport of this device (`chat.subscribe_push` with
      `transport: "socket"`). For each `chat.device_push` and `reminder` of the events socket, the page asks the
      app to show a notification ([`nativeNotifications.ts`](src/lib/nativeNotifications.ts)). The sender and
      the text show only when the organization selects **Sender and text** and the app is not locked. The page
      reads that setting again before each notification with text. It shows no reminder that has `quiet: true`
      (the quiet hours of the person).
    - A click on a notification sends `asterra-native-open` with a path. The page opens the path only if
      `isDeepLinkPath` accepts it.
    - **Settings › Notifications** shows **Turn on app notifications** in place of the Web Push button. On a phone, it
      says that phone notifications come in a later release.
    - The account menu has **Workspaces**, which shows the workspace list of the app. The sign-in page and the
      error page ("Asterra is not available") have no account menu, so they show a **Workspaces** button
      ([`NativeWorkspacesLink.tsx`](src/shell/NativeWorkspacesLink.tsx)).
    - On a computer with 2 or more saved workspaces, the workspace rail shows at the left of the product rail, as
      in Slack ([`WorkspaceRail.tsx`](src/shell/WorkspaceRail.tsx), [`workspaceRail.ts`](src/lib/workspaceRail.ts)).
      The app gives each entry a key, the nickname, `current` and an unread dot, and no hostname of a different
      workspace. An entry with no nickname shows "Workspace N". A click, or Command (macOS) or Control + 1 to 9,
      calls `switchWorkspace`. The **+** button opens the workspace list. The page reads the list again after each
      `asterra-native-workspaces` event. The rail does not show at 900px and below, on a phone, in an older app, or
      while the app is locked. The shortcut works only while the rail shows. The current entry has a bar at its
      left. The outline is only for the keyboard focus. The tests of the rail component run in jsdom with axe (the project `web-dom`).
    - The server closes the events socket with `replaced` when the person opens too many. Then a banner says that this
      window gets no notifications, with **Try again** ([`NativeSocketBanner.tsx`](src/shell/NativeSocketBanner.tsx)).
    - Offline mode ([Offline mode](#offline-mode)) uses `offline.get()` and `offline.set()` of the bridge. Both
      refuse a locked app. After an unlock, the app sends `asterra-native-lock` with no data, and the page calls
      `offline.get()` again (`onNativeLock`).
    The button works only after an owner or an admin turns on device notifications in Admin › Chat. Until then, the card says so.
    When an admin replaces the VAPID key, the app renews the subscription on the next start or account change.
    If the browser refuses renewal, Settings shows the error. Select **Turn on device notifications** to try again.
  - The active tab can play a short tone after the person interacts with the page.
  - The gear opens **Room settings** for each member, including direct messages. **Notifications** sets only that member’s preference.
    Select **Use account default** and **Save changes** to clear the room override.
    The owner of a named room can also select **Edit** to change its name and topic.
    **General access** of a named room is **Only members** or **Everyone in the organization**, with the two check boxes
    for agents and service accounts (`AccessControl`, `chat.set_room_access`). A change saves at once. The API calls the
    two kinds `private` and `public`, and the texts of the app say "open room" for a public room. The dialog **New room**
    has the same choice without the check boxes.
    See the [room header](../../docs/screenshots/room-settings/header.png), [desktop settings](../../docs/screenshots/room-settings/desktop.png), [room editor](../../docs/screenshots/room-settings/edit.png), and [phone settings](../../docs/screenshots/room-settings/phone.png).
  - The rail has the mark of Asterra, which goes to the inbox, and a link to each product: Mail,
    Chat and Drive. The link of the product on screen has `aria-current`. For a person with more
    than one mailbox, the Mail link goes to the overview of Mail (`/mail`). For each other person,
    it goes to the inbox. The editors of Docs and Sheets are part of Drive.
  - After the products, the rail has **Activity** (`/activity`), with a badge of the unread count.
    See [Activity](#activity).
  - When the pointer is on the mark, a tooltip shows `Asterra - <version>`, for example
    `Asterra - 0.3.0`. The version comes from the root `package.json`. The Vite build puts only
    this string into the bundle ([`vite.config.ts`](vite.config.ts), [`version.ts`](src/lib/version.ts)).
  - Below a rule, the rail has **Admin** for owners, admins and the sponsors of agents. At the
    bottom, the rail has **Settings** and the account button. For a member, the rail asks for one
    agent of that sponsor (`directory.list_principals` with `sponsor_id`, the kind `agent` and a limit
    of 1), not for the directory. The sponsor of only a service account gets no **Admin**.
  - When an owner or an admin turns on feedback in Admin › General, the rail has **Feedback** above
    **Settings** (see [Feedback](#feedback)). Feedback is off by default, so the rail has no button then.
  - The account button opens a panel with the name, the address and the role of the person, the
    **Appearance** choice, **Profile and status**, and **Sign out**. **Profile and status** opens the
    profile page of the person (`/people/<own id>`). Escape closes the panel, and the focus goes back
    to the button.
  - **Appearance** is Light, Dark or System. A choice applies at once. System follows the device,
    also when the device changes while the page is open. The choice is saved in this browser only
    (see [Data inventory](#data-inventory)), and each open tab follows a change.
  - Mail, Drive, Chat and Admin have a sidebar next to the rail. Each sidebar starts with the name
    of the product. In Mail, the address of the open mailbox is under the name. In Drive, your own
    address is under the name. Chat and Admin show only the name, because an instance can have
    more than one mail domain.
  - Each page starts with a header row: the title of the page at the left, and the search box and
    the controls of the page at the right.
  - The search box is in the header row of Mail and of Drive. In Drive, the search box finds items
    (`/drive/search?q=<query>`). In a shared drive, it finds the items of that drive. Chat has a search box in the header of a room,
    and its own Search view.
  - At 900px and below, the rail and the sidebar are a drawer. The menu button at the left of the
    header row opens the drawer (`aria-expanded`, `aria-controls`). When the drawer opens, the focus
    goes to the first item of the sidebar, or of the rail on a page with no sidebar. Escape, a click
    outside the drawer and a new page close the drawer. When the drawer closes, the focus goes back
    to the menu button. The drawer also closes when the page gets wider than 900px, for example
    when a phone turns on its side. The drawer scrolls by itself, and at least 16px of the page shows
    next to it.
  - On a phone, the page uses the full screen (`viewport-fit=cover`). The shell, the drawer, the
    dialogs that fill the screen, the toasts and the account panel stay clear of the notch and of the
    home indicator (`env(safe-area-inset-*)`). On Android, the page gets smaller above the on-screen
    keyboard (`interactive-widget=resizes-content`).
  - Safari on iOS does not make the page smaller: the keyboard covers the bottom of the page, and Safari
    moves the full page up. [`keyboardViewport.ts`](src/lib/keyboardViewport.ts) reads the visual viewport
    and gives the shell the height that shows (`--visible-height`). The page stays at its top, so the
    header and the messages of a room show above the box. A scroll area moves until the text cursor
    shows. The box for a message of Chat and its mention list use the same height for their limit. With
    a pinch zoom, the page does not move itself: the person moves it. A modal dialog keeps its size,
    and Safari shows its fields.
  - At 600px and below, the search box is an icon button in the header row. With the focus, the box
    opens across the row. While the box has a query, the box shows in place of the title.
  - "Skip to content" is the first link of each page.
- **Mail.** A header row with the title of the view, the search box, Refresh and the gear of the
  mailbox settings, a sidebar with the system views and the user labels, a thread list and a thread view.
  - A slash in a label name makes a nested label. The sidebar shows `Clients/Northwind` as
    "Northwind" under "Clients". When no label has the parent name, the parent shows as a group row
    that is text, not a link. The link of a nested label has the full path as its accessible name,
    so a screen reader reads "Clients/Northwind".
  - The labels collapse ([`labelTree.ts`](src/features/mail/labelTree.ts)). A row with nested labels has
    a chevron at the right that hides and shows them. The **Labels** heading is a button that hides and
    shows all the labels. Both buttons have `aria-expanded`. The browser keeps the collapsed rows for each
    person and each mailbox ([Data inventory](#data-inventory)), so a reload keeps them.
  - The Labels section is closed by default. When the person opens or closes it, the app saves the choice
    in the mail settings of the person (`sidebar.labels_expanded` of `mail.update_settings`). The choice
    stays after a reload and a sign-out, and on each browser of the person. One choice applies to the
    Labels section of each mailbox. Until the settings load, the section is closed.
    [`mailSettingsSync.ts`](src/features/mail/mailSettingsSync.ts) sends one save at a time, so the server
    gets the last choice last. An answer to a request that started before a click does not change the
    section on the screen. When a save fails, a toast shows and the app loads the settings again.
  - The New label dialog tells the user that mail to `user+name@` gets the label with that name.
  - At 900px and below, the sidebar is part of the drawer of the shell.
  - The header row is always one row. While the actions show, for a selection or for an open thread,
    a header row of 800px or less has no search box.
  - At 600px and below, the actions are a bar at the bottom of the screen, and toasts show above
    the bar. The header row then has only the menu button and the count of the selection, or the
    Back button.
  - The thread list shows the participants, the subject, the snippet, a short date, a star and a
    checkbox. Unread threads are bold. "Older" loads the next page.
  - A thread row shows the user labels of the thread as quiet chips before the date: two labels at
    most, then the number of the other labels. At 900px and below, a row shows one label. A
    paperclip shows that the thread has attachments.
  - A selected row has a fill. The row at the keyboard cursor has a bar at its left. When the link
    of a row has the keyboard focus, the focus ring is around the full row.
  - The loading, empty and error states of the list and of the thread view are in the center of the
    page. The empty state and the error state have an icon on a tile.
  - The toolbar acts on the selection or on the open thread: archive, report spam, trash, mark as
    read or unread, star, Snooze, apply a label and remove a label. The spam and trash views show "Not
    spam" and "Restore". An action that moves threads shows a toast with "Undo". Undo gives each thread
    back only the labels that the action changed on it (`undoChanges` in `actions.ts`). An open thread that
    still loads gets no undo, because the app does not know its labels yet. A change of only the time of a
    snooze has no undo.
  - The thread view shows each message with its sender, recipients, date, labels, body,
    attachments and, for sent mail, the delivery status of each recipient.
  - External mail gets a sender notice. It tells the verdict of the server (`sender_verification`) in
    plain words, and it names the domain of the sender:
    - "Verified sender": a quiet notice with a green shield. A verified sender is not a safe message,
      so the notice keeps the caution about links, attachments and requests.
    - "Unverified sender": a warning. A server that sends no verdict gives this notice too.
    - "Sender check failed": a red notice.

    "Details" opens the SPF, DKIM and DMARC results (`senderCheck.ts`). Each result has a name and one
    sentence. A result that is not a pass and not a failure is muted, not red.
  - A message of the own mailbox with a calendar part gets the card **Invitation** (`InvitationCard.tsx`, from
    `calendar.get_mail_invitation`). It shows the title, the time in the zone of the browser, the place, the
    organizer and the state on the calendar. For an invitation that can be answered, **Yes**, **Maybe** and
    **No** call `calendar.respond_to_mail_invitation`. **Open in Calendar** opens the week of the meeting.
    An answer by mail shows who answered what. Each text comes from the sender and shows as text only.
  - A message with the SPAM label gets a "This message is in Spam" notice, because it can be in a
    thread with other messages. The notice of a failed sender tells it, so such a message gets one notice.
  - The last message and each unread message are open. Each other message is collapsed: one line
    with the initials of the sender, the name, the snippet, a paperclip when it has attachments,
    and a short date. A click on the line opens or closes the message.
  - An open message shows the initials of the sender in an avatar, the name in bold, the address
    and the full date in muted text, and the recipients under the name. Each recipient shows with the
    address. The reader does not show as "me", so the line tells which address got the mail.
  - When the pointer is on the header of an open message, a copy button shows next to the address of
    the sender. The button puts the address on the clipboard. On a touch screen, the button always shows.
    The address and the button are outside the toggle, because a button cannot hold a button. The person
    can also select the text of the address. The toggle covers the rest of the header, so a click there
    closes the message. The address and the date are the description of the toggle (`aria-describedby`).
  - An attachment is a file card: an icon, the name, the size and the type, and a Download button.
    The delivery status of a recipient is a chip with a dot, the address and the status.
  - In a very large thread, `mail.get_thread` leaves out the bodies of older messages
    (`body.omitted`). When such a message is expanded, the app gets its body with
    `mail.get_message`. The message shows a loading state, or an error with "Try again". A
    collapsed message causes no call. Reply, Reply all and Forward wait for the body.
  - When an unread thread opens, the app removes UNREAD with `mail.modify_threads`. When a refresh
    brings a new unread message into the open thread, the app removes UNREAD again. The app keeps
    the set of unread message ids that it marked, so it does not send the same change twice.
  - The composer is a modal dialog. It does new mail, reply, reply all and forward, with
    attachments. One idempotency key for each composed message makes a retry safe. Focus shows the
    same composer in the page, under the message (`frame="inline"`). The inline composer gives the focus to the same
    field as the dialog does, and Escape closes it.
  - Ctrl+Enter, or Cmd+Enter on a Mac, sends the message from each field of the composer. The keys do not
    send from the link dialog of the editor.
  - Each field label of the composer ends with a colon, for example `To:` and `Subject:`. Each row
    sizes its own label, so the text field starts right after the label.
  - The first row is **From:**. In a new message and a forward, it is a list
    ([`Select.tsx`](src/lib/Select.tsx)) of each address that the person can send from: the own
    address, then each shared mailbox and each mailbox of a different person with `mail.send` (`fromOptions` in
    [`mailboxNav.ts`](src/features/mail/mailboxNav.ts)). The aliases of each mailbox (`aliases` of
    `mail.list_mailboxes`) come after its primary address. The list shows also when it has one address.
    `mail.send` gets the `mailbox_id` of the chosen address, so the sent copy goes into that mailbox. For
    an alias, it also gets `from_address`. The aliases of a mailbox use the signature of the mailbox.
  - A new message and a forward start with the default address of the open mailbox (`defaultFromId`):
    the saved `default_from` of the person while they can send from it, or else the open mailbox. A reply
    comes from the mailbox of its conversation, because only that mailbox has the message that it
    answers. So the From of a reply lists only the addresses of that mailbox: its primary address and
    its aliases. With no alias, the From is text, with no list.
  - A reply comes from the alias that got the message, or from the alias that sent it (`replyDraft` in
    [`compose.ts`](src/features/mail/compose.ts)). When the primary address got it too, the reply comes
    from the primary address. Reply all never adds an alias of the open mailbox as a recipient.
  - The default address of a mailbox in its settings is a mailbox, so that list has no aliases.
  - "Add Cc and Bcc" is at the end of the To row. "Attach files" is at the left of the last row.
    Discard and Send are at the right. An attached file is a file card with a Remove button.
  - Each address field (To, Cc and Bcc) is an ARIA combobox ([`RecipientInput.tsx`](src/features/mail/RecipientInput.tsx)).
    While the person types an address, a list under the field shows the addresses that the open mailbox
    sent mail to (`mail.suggest_recipients`, 8 at most), also after a change of the From. The part that matches the typed text is
    bold. The address can be in any position of the field, not only the last one. In the form
    `Name <address`, the list uses the text after the angle bracket.
  - The arrow keys select an address in the list, and the list scrolls to show it. A new character
    clears that selection. Enter takes the selected address and does not send. Tab takes it, and the
    focus moves on. A click takes it. Escape closes the list and keeps the composer open.
  - After a completion at the end of the field, a comma and a space follow the address, so the next
    address can start at once.
  - The first address of the list is selected. When the typed text is a full address that is not in
    the list, no address is selected: so Enter never replaces an address that the person typed in
    full. An address that is in To, Cc or Bcc already is not in the list.
  - The field asks the server 120 ms after the last key, and keeps each answer for the life of the
    composer. While a new answer loads, the list keeps the addresses of the last answer that still
    match, and no address is selected: that list can be incomplete. A failed call closes the list,
    and the field works as before.
  - The message body is a rich-text editor on [ProseMirror](https://prosemirror.net). The editor
    and its formatting toolbar are in one rounded box. The
    formatting toolbar at the bottom of the box has bold, italic, underline, strikethrough, link, numbered
    list, bulleted list, quote and remove formatting. Each button has a shortcut, which its tooltip
    shows: `Ctrl` (`⌘` on a Mac) with `B`, `I`, `U`, `K` or `\`, and `Ctrl+Shift` with `X`, `7`, `8`
    or `9`. `Ctrl+[` and `Ctrl+]` change the level of a list item. `Shift+Enter` starts a new line in
    the same paragraph.
  - The message body has no focus ring. The text caret shows the focus.
  - The toolbar is one tab stop. The arrow keys, Home and End move between its buttons. A toggle
    button has `aria-pressed`. A click on a button does not take the focus from the editor.
  - The link dialog takes the text to show and a web or email address. An address without a scheme
    gets `https://`, or `mailto:` when it is an email address. Only `http`, `https` and `mailto`
    links are accepted. With the cursor in a link, the dialog edits or removes the whole link.
  - `mail.send` gets both forms of the body: `html` for the formatting, and `text` for mail apps
    without HTML. In the HTML, each paragraph is a `<div>`, as in most mail apps. In the text, a
    list item starts with `- ` or `1. `, a quote line starts with `> `, and a link is `text <address>`.
  - Each new message, reply and forward starts with the signature of the mailbox that sends it
    (`withSignature` in [`compose.ts`](src/features/mail/compose.ts), from `mail.get_mailbox_settings`):
    two empty lines, the line `-- `, and the signature. The signature is above the quote of a reply and
    the header of a forward. A draft with only the signature closes without a question. The person can
    change or remove the signature in the draft.
  - A change of the From puts the signature of the new mailbox in place of the old one (`swapSignature` in
    [`signatureSwap.ts`](src/features/mail/signatureSwap.ts)). The focus stays on the From.
    - A body that the person did not change starts again with the new signature.
    - In a changed body, the lines of the old signature change, also a `> ` line. When the person changed
      those lines, the body stays as it is.
    - A changed body without a signature gets the new one above the quote of a reply or the header of a
      forward, or at the end when the person changed that text.
    - A membership without `mail.read` cannot read the signature of its mailbox (`forbidden`), so the body
      then gets no signature. After another error, the body stays as it is, and the composer asks the
      person to check the signature.
    - While the signature loads, **Send** waits, so a message never goes from the new address with the
      signature of the old one. A signature that did not load before the composer opened loads in the
      composer in the same way.
  - A reply or forward starts with the draft text from [`compose.ts`](src/features/mail/compose.ts).
    Each line becomes a paragraph, and a run of `> ` lines becomes a quote block. A line that starts
    with `>` and no space stays text, so an unchanged draft sends the same text. Quotes nest to a
    depth of 8 at most. Deeper `> ` markers stay as text.
  - Pasted HTML keeps only what the editor can show. Pasted plain text keeps its empty lines.
  - The composer and the editor are a separate chunk. The mail app loads the chunk after it starts.
    While the chunk loads, the composer dialog shows a loading state. If the chunk cannot load (the connection is down, or a deploy removed the files of this
    version), a dialog asks for a reload.
  - The composer refuses a file before it reads the file, when the file makes the message larger
    than `MAIL_LIMITS.messageBytes`. Send shows the same error.
  - A recipient is external when its domain is not in `mail_domains` from `mail.get_profile`. When
    a recipient is external, the composer shows the 5 MB limit of Cloudflare Email Service. Send
    stops a message that is larger than `MAIL_LIMITS.externalMessageBytes` and has an external
    recipient.
  - A forward cannot attach the files of the original message. The forwarded header names them in
    the line `Attachments (not included): …`. Inline images are not in this line.
  - The app polls `mail.get_profile` every 15 seconds while the tab is visible, and on window
    focus. When the version changes, it gets the labels, the list and the open thread again.
  - Each change in Mail asks for the list, the labels, the tabs of the split inbox, the profile and the pending
    drafts again. Each of them has one request at a time (`useLatestLoad` in
    [`latestLoad.ts`](src/lib/latestLoad.ts)). A change that comes while a request runs starts no second request:
    one more request runs after it. For the list, the result of the request that runs is discarded, because it can
    be older than the change. So many changes in a short time, for example in Focus, do not make a queue of
    requests on a slow connection, and the request of the next page does not wait behind them.
  - Keyboard shortcuts: `j`, `k`, `o`, Enter, `u`, `` ` ``, `~`, `e`, `#`, `s`, `+`, `-`, `b`, `x`, `c`, `r`, `/` and
    `?`. Press `?`
    to see the list, in five groups (`SHORTCUT_GROUPS` in
    [`ShortcutHelp.tsx`](src/features/mail/ShortcutHelp.tsx)). Shortcuts do not work while the focus is in a text field.
- **Inbox splits** ([`SplitTabs.tsx`](src/features/mail/SplitTabs.tsx), with the rules in
  [`splits.ts`](src/features/mail/splits.ts)). When the mailbox has splits (`mail.get_inbox_splits`), the inbox
  shows a row of tabs under the toolbar: one for each label split, then Other. Each tab shows its unread
  count. The list of a tab is `mail.list_threads` with `split`. The inbox shows the first tab until the person
  chooses one, and the choice stays while the mailbox has that split. `` ` `` and `~` move to the next and the
  previous tab. The list of the inbox waits for the first answer of `mail.get_inbox_splits`, so it does not show
  the full inbox before the tabs. The tabs load again with the labels, after each change. The toolbar has **Important** (or
  **Not important**), and `+` and `-` do the same. A row shows the chip Important before its user labels. A
  row whose label change moves it to a different split leaves the list at the next refresh.
- **Snooze** (`/mail/snoozed`, [`SnoozeDialog.tsx`](src/features/mail/SnoozeDialog.tsx), with the rules in
  [`snooze.ts`](src/features/mail/snooze.ts)). A snooze takes a conversation out of the inbox until a time that
  the person picks.
  - **Snooze** in the toolbar opens a list of times under the button
    ([`SnoozePicker.tsx`](src/features/mail/SnoozePicker.tsx)), so one more click snoozes: **In 3 hours**,
    **Tomorrow** (8:00) and **Next week** (the next Monday, 8:00), each with its time (`snoozePresets`). On a
    Sunday, **Tomorrow** is that Monday, so **Next week** does not show. The control is the list control of
    "Label as…" (`Select`).
  - The last option of the list, **Pick a date and time…**, opens the dialog **Snooze until**. The `b` key
    opens the dialog too, because it also acts on a row with no selection. The dialog has the same times and a
    field for a date and a time (`datetime-local`), which starts at tomorrow, 8:00. The times are in the time
    zone of the browser. A time that is not later than now shows an error, and the dialog stays open.
  - A time calls `mail.snooze_threads`. The conversation leaves the inbox, and a toast tells the time, with
    **Undo**. The server puts the conversation back at the top of the inbox at that time.
  - The sidebar shows **Snoozed** after the inbox, with the number of all its conversations (`navCount` in
    `views.ts`). Its list uses the query `in:snoozed`.
  - A row of a snoozed conversation shows a clock and its time before the date, in each list (`snoozeTime`).
  - When each target is snoozed, the button changes the time, and **Unsnooze** shows after it. Unsnooze removes
    `SNOOZED` and adds `INBOX` (`mail.modify_threads`). Its Undo snoozes the conversation again until the time
    that it had. A conversation whose time the page does not know gets no Undo. The spam and trash views have
    neither action, and a search of the mail that the Screener holds has neither.
- **Focus** ([`FocusReply.tsx`](src/features/mail/FocusReply.tsx), with the rules in
  [`focusReply.ts`](src/features/mail/focusReply.ts)) shows the conversations of a list one at a time, in the order
  of the list, newest first. The conversation is in one column of 760px.
  - Each list except Spam and Trash has Focus: the inbox, Snoozed, Starred, Sent, All mail, each label and each
    search. A search of the mail that the Screener holds has no Focus, because the server does not move that mail.
    A search that names spam, trash or anywhere, and the label path of Spam or Trash, have no Focus either. The
    Focus path of such a list goes to the list. The label path of a different system label with a view, for
    example `/mail/label/INBOX/focus`, works as that view.
  - The path is the path of the list and `/focus`, for example `/mail/inbox/focus`, `/mail/label/<id>/focus` or
    `/mail/search/focus?q=…`. A team or agent mailbox has the same paths under its own path (`focusPath`).
  - The header row of a list with rows has **Focus** at its right, with the icon `focus` (the Iconoir file
    `position.svg`). At 900px and below, the button shows its icon only.
  - The header row of Focus shows the name of the list after the title. A phone does not show it: the Back button
    names the list. In a search, the search box shows the query.
  - A strip under the header row has **Previous**, the position and **Next** at its left. The position is, for
    example, "3 of 12", or "3 of 50+" when more can come. After the first clear, "4 done" counts the conversations
    that the person cleared in this visit. The actions of the conversation are at the right of the strip. A bar
    of 2px on the border of the strip shows the part of this visit that is done (`progressFraction`).
  - At 600px and below, Previous and Next are icons at the two ends of the strip. The actions are in a bar at the
    bottom of the page, as the actions of a selection in the list. The bar does not show while the reply is open.
  - The actions, from left to right: **Spam**, a second **Archive** in some lists, **Snooze**, and the primary
    button. Reply, Reply all and Forward are under the message. The primary button and the second Archive follow
    the list and the labels of the conversation (`primaryAction`, `showsArchive`), so two buttons never do the
    same change:

    | List | Primary button (`e`) | Second Archive | Snooze (`b`) | After a reply |
    | --- | --- | --- | --- | --- |
    | Inbox | Archive | No | The conversation leaves the list | The page archives the conversation |
    | Sent, All mail, a search | Archive when the conversation is in the inbox. Else Done, which changes nothing and shows the next conversation | No | The conversation stays in the list | No change |
    | Snoozed | Done, which changes nothing and shows the next conversation | No | The conversation gets the new time and stays in the list | No change: the time of the snooze decides |
    | Starred | Done: removes the star | When the conversation is in the inbox | The conversation stays in the list | The star stays |
    | A label | Done: removes the label | When the conversation is in the inbox | The conversation stays in the list | The label stays |

  - **Snooze** is the list of times of the toolbar (`SnoozePicker`), and `b` opens the dialog. After the person
    picks a time, the conversation is cleared in this visit, and the focus goes to the subject of the next one.
    While the reply has text, a time of the list asks before it snoozes, and the `b` key does nothing.
  - **Spam** adds `SPAM` in each list. The conversation then leaves each list except Spam.
  - After Archive, Spam, Snooze, Done or a send, the next conversation shows. At the end of the list, the previous
    one shows. When no conversation stays, the page shows the finish state. Previous and Next stop at the two
    ends. They have `aria-disabled` there, not `disabled`, so they keep the focus.
  - After a send, the reply of the next conversation opens with the focus in the message. So the person answers
    one conversation after the other with no click. No toast shows for a send. A toast shows when the delivery to
    a recipient failed.
  - In the inbox, the page archives the conversation after the send (`mail.modify_threads`). A failed archive
    shows a toast. The archive after a reply has no Undo.
  - A button that stays on screen keeps the focus, so a second click acts on the next conversation. After a key,
    and after the second Archive, the focus goes to the subject heading of the next conversation. When no
    conversation stays, the focus goes to the page.
  - After each move, a live region says the position, the subject and the people, for example "Conversation 3 of
    11: Hiring plan, from Ana Lopez.". After a send, the text starts with "Reply sent.".
  - The new conversation comes in with a short motion: from the right after Next and after an action, and from the
    left after Previous and after Undo. With `prefers-reduced-motion`, it shows at once.
  - Archive, Spam, Snooze and Done each show a toast. The toast has **Undo** when the change altered the
    conversation. **Undo** puts the conversation back at its old place and shows it, with its reply closed. While
    the reply on screen has text, Undo only puts the conversation back into the order. When the Undo fails, the
    next conversation shows. Undo and the end of a request read the state of the page at that time, not at the
    time of the action.
  - The page shows the newest message that the mailbox got, with Reply, Reply all and Forward. A forward can join
    the conversation, and a reply to it would go to the wrong people. When each message is a sent message, the page
    shows the newest one. **Show 2 more messages** in the line of the people shows the other messages of the
    conversation. The subject is a link to the conversation.
  - Reply and Reply all open the composer in the page, under the message. Forward opens the composer dialog,
    because a forward does not answer the conversation. `r`, `a` and `f` do the same. In a very large thread, the
    server can leave out the body of the message. The keys and the step after a send then wait until the page has
    the body, as the buttons do (`replySource`).
  - The page has one reply at a time. While the reply has text, Previous, Next and the actions ask "Discard your
    reply?", and the keys do nothing. A reply with no text closes with no question.
  - While the reply has text, the app asks "Discard your reply?" before it leaves the page
    ([`navigationGuard.ts`](src/lib/navigationGuard.ts), which `navigate()` asks). The browser asks before it
    closes or reloads the tab. The Back button of the browser does not ask: a `popstate` event cannot stop.
  - The page gets the thread of the next conversation before it shows (`mail.get_thread`), so Next is fast. It
    keeps the threads of the last 10 conversations. A thread that has fewer messages than the list does not show.
    The reply that opens after a send waits for the own thread of the conversation. The conversation on screen
    gets its thread again only when the list shows a new message in it.
  - The page loads the first 50 conversations. When the conversation on screen is one of the last 5 loaded, the
    page gets the next page. Next at the last loaded conversation waits for that page (`aria-busy`). A different
    move, an action or a reply that opens ends the wait. A failed request shows a toast, and Next then asks again.
  - With more pages, the total of the position comes from the count of the label of the list (`waitingCount`).
    That count also has the cleared conversations that stay in the list, for example a starred conversation after
    a reply, so the page subtracts them. All mail and a search have no label count. The total then has a plus.
  - When each loaded conversation is cleared and the list has more pages, the page gets the next page
    (`queueView`). A refresh cannot do it, because a list can keep the cleared conversations, for example All mail
    after Archive. If the next page does not load, the page shows **Older**. **All caught up.** shows only at the
    end of the list.
  - A conversation that the person cleared in this visit comes back only when a new message comes in it (`isGone`,
    used by `mergeQueue`). The log keeps the number of messages of each cleared conversation: the larger of the
    list and the thread that the page showed, with one more after a reply. A new visit shows it again. A
    conversation that comes back goes to the end of the order.
  - A refresh does not change the conversation on screen. When that conversation left the list, for example after
    a reply by a different member, it stays with the note "This conversation is not in Starred now.". It leaves
    the order when the person moves away.
  - When no conversation stays, the page shows **All caught up.**, what the person answered, archived, marked as
    done, snoozed and marked as spam in this visit, and a list of those conversations (at most 8, then
    a count). Each is a link to the conversation. **Go to the inbox** follows. After a list that is not the
    inbox, the link back to that list is second. A page that opens with no conversation shows the empty state.
  - Focus does not mark a conversation as read.
  - The shortcuts work in Focus: `j` or `→` for Next, `k` or `←` for Previous, `r`, `a`, `f`, `e` for the primary
    button, `b` for Snooze, `!` for Spam, `o`, `c`, `/` and `?`. `u` goes back to the list.
    Shift with an arrow key does not move: it selects text. The shortcut help has a Focus group.
  - Without `mail.modify`, Focus has no Spam, Archive, Snooze or Done, and a reply in the inbox does not archive.
    Without `mail.send`, it has no Reply. The notice of the list says why. The mailbox of an agent shows the
    notice of a read-only mailbox, because each conversation that shows is opened, and the audit log records it.
- **Mailbox tree.** When the person can use more than the own mailbox, the sidebar shows a row for
  each mailbox (`mail.list_mailboxes`, `mailboxNav.ts`). "My mailbox" is first, then the shared
  (team) mailboxes, then the mailboxes of the people who let the person use them (kind `delegated`), then
  the agent mailboxes. The sidebar has no group headings.
  - Under an expanded mailbox row, the sidebar shows the folders and the labels of that mailbox.
    The chevron on the right of the row expands or collapses it (`aria-expanded`).
  - Until the person uses a chevron, only the open mailbox is expanded. The shell keeps the state,
    so it stays when the mailbox changes. The state is not saved: a reload resets it.
  - On the overview (`/mail`), no mailbox is open, so each mailbox row is collapsed (`isExpanded`). When the
    person comes to the overview, the rows that the person expanded before also collapse. A chevron expands
    a mailbox there, as on each other page.
  - The name of a mailbox opens its inbox and expands the mailbox.
  - An expanded mailbox that is not open gets its labels when it expands, and again after each
    mailbox switch. Its counts do not change with the poll. Labels can be added and deleted only in
    the open mailbox.
  - A deep link to a mailbox that is not in the list gives that mailbox a row, so its folders show.
  - A person with only the own mailbox sees the folders and the labels with no mailbox rows.
  - The Compose button of Mail fills the width of the sidebar.
  - The web app uses `mail.get_settings` and `mail.update_settings` only for the default From address of
    each mailbox (`default_from`). Their sidebar settings are for the mailbox sections that the sidebar no
    longer has.
- **The overview** (`/mail`, [`MailOverview.tsx`](src/features/mail/MailOverview.tsx),
  [`overview.ts`](src/features/mail/overview.ts), [`overview.css`](src/features/mail/overview.css)). The page tells a
  person with more than one mailbox where to start. It follows the home page of Chat.
  - **Who gets it.** A person gets the overview when `mail.list_mailboxes` has a mailbox with `mail.read` that is not
    the own mailbox (`hasOverview`). It is the rule of the mailbox rows of the sidebar. For that person, the Mail link
    of the rail goes to `/mail`. Each other person goes from `/mail` to `/mail/inbox` with `replace`, so Back does not
    return to the overview. Until the list of the mailboxes is there, `/mail` shows **Loading…** and does not load
    the chunk of the overview. `/`, the mark of Asterra and each deeper mail path do not change.
  - **The way back.** The sidebar has an **Overview** item above the mailbox rows. On the overview, it has
    `aria-current` and no mailbox row is current. The page is in the mail app of the own mailbox, as the approvals
    view is, so **Compose** and the shortcuts `c`, `u` and `?` work there.
  - **The sidebar.** The page shows each mailbox, so the sidebar shows the folders of no mailbox: each mailbox row
    is collapsed. Until the list of the mailboxes is there, the sidebar shows no folders.
  - **The top.** A greeting for the hour of the device, and one line that tells the unread conversations, the
    mailboxes with unread mail, the mail to approve and the senders in the Screener, or "You are up to date."
  - **Waiting for your approval.** It shows when mail waits for the approval of the person, or when mail of the
    person waits. It shows the 3 newest drafts. Each row opens the review of its draft (`/mail/approvals/<drf_id>`).
  - **Mailboxes.** One card for the own mailbox, each shared mailbox and each delegated mailbox. A card shows the
    name, the kind, the rights (**Read only** or **Read and send**), the address and the unread count. The head
    link has the reason of the rights as its description and as its tooltip. The card shows the 3 newest unread
    conversations of the inbox, with the sender and the subject as plain text. The card has no snippet and no
    sign-in code. The foot links to the search `is:unread in:inbox` of the mailbox and to its Screener.
  - **The order of the cards.** The mailboxes with unread mail come first, then the mailboxes with senders in the
    Screener, then the mailboxes that are up to date, then the mailboxes that did not load. In each group, the order
    of the sidebar applies. The page makes the order one time for each visit, so no card moves below the pointer. A
    page shows 6 cards, and **Show more** shows the rest. The focus then goes to the first card that was hidden.
    The agent rows do the same.
  - **Agent mailboxes.** For an owner or an admin, a row for each agent mailbox. The page reads nothing for these
    rows, because the unread state of an agent mailbox is the state of the agent.
  - **Data.** The page uses existing operations only. For each card other than the own one, it reads
    `mail.get_profile` at the start, each 60 seconds while the tab is visible, and on a focus of the window. The own
    card uses the profile poll of the mail app. A mailbox with a read that did not end gets no second read. A card
    with unread mail reads `mail.list_threads` (`limit: 3`) only when the `version` of its mailbox changes. A read of
    the conversations that failed starts again on a new `version`, on the 60-second poll, or on a focus of the
    window. At most 4 reads of the page run at the same time, the two operations together. The page stores nothing.
  - **The cost in D1.** Each `mail.get_profile` of a shared or delegated mailbox also reads D1: the dock does the
    membership check and reads the mail domains. Thus, for a person with P mailboxes, P − 1 polls each minute for each
    open tab reach D1. A possible later option is a `counts` option on `mail.list_mailboxes`. It gives the counts of
    all the mailboxes in one call.
  - **States.** Loading shows placeholders. A card that did not load shows **Try again**, and the other cards still
    show. A card of a mailbox that the person cannot use now reads the list of the mailboxes again, so the card
    goes away. The page does that one time for each mailbox in a visit. A list of mailboxes that did not load shows
    **Try again** and a link to the inbox.
  - **Layout.** Two columns of cards when the page is 760px wide or more (a container query), and one column below
    that. Nothing scrolls sideways at 320px. Targets are 44px on a touch screen.
- **The Screener** (`/mail/screener`, `/mail/screener/history`, and the same paths under a team or agent
  mailbox, [`Screener.tsx`](src/features/mail/Screener.tsx), [`screener.ts`](src/features/mail/screener.ts)).
  The sidebar shows **Screener** after the inbox of the open mailbox, with the number of senders that wait
  (`screener_pending` of `mail.get_profile`). It shows while the Screener is on, and while senders wait after
  it went off. The view replaces the list in the main pane, as the settings view does, and is a separate
  chunk. **Waiting** lists the senders that wait (`mail.list_screener`): the name and address, the subject
  and snippet of the newest message as plain text, the number of messages, a link that opens the newest
  message in the search `in:screener`, and **Screen in** and **Screen out** (`mail.screen_sender`). The
  buttons name the sender for a screen reader. After a decision, the row goes, a toast tells the result,
  the focus goes to the next row, and the counts load again. After the last row goes, the focus goes to
  the text of the empty list. While the Screener is off, the toast of a decision **out** tells that the
  decision is stored. In a search of held mail (`in:screener`, `in:screened_out`), the toolbar and the
  keys offer only the read state and the star: the server refuses a different label on held mail. **History** lists the senders that a person
  screened out or in, with who decided and when, a button for the other decision, and a form that screens
  out an address that did not write yet. Without `mail.modify`, the view has no buttons and says why. When
  the Screener is off, a notice says so. Each list has loading, empty and error states, and **Load more**.
- **Approvals** (`/mail/approvals`, `/mail/approvals/log` and `/mail/approvals/<drf_id>`,
  [`Approvals.tsx`](src/features/mail/Approvals.tsx), [`DraftActions.tsx`](src/features/mail/DraftActions.tsx),
  with the words and the edits in [`approvals.ts`](src/features/mail/approvals.ts)). The outbound policy of an
  agent can refuse a recipient, and the approval rule of a mailbox can apply to the sender. The mail then
  waits for a person ([pending drafts](../dock/src/mail/README.md#pending-drafts)).
  - The sidebar shows **Approvals** in the own mailbox, after the Screener, with the number of drafts that the
    person can decide (`mail.list_pending_drafts`). It shows while a draft waits and while the view is open.
    It also shows while mail of the person waits (`role: "author"`). The badge counts only the drafts that
    the person can decide. The count loads again each minute and when the window gets the focus.
  - The view loads in its own chunk. **Waiting** lists the drafts: the sender, the mailbox when it is not the
    own mailbox of the sender, the subject, a snippet, the recipients, the cause of the hold (`holdText`)
    and the expiry.
  - **Your mail that waits** lists the drafts that the person wrote, with **Cancel**
    (`mail.cancel_pending_draft`) and **Open**. The review of such a draft has **Cancel this mail** and no
    decision.
  - Each row has **Approve**, **Reject** and **Review and edit**. One click on **Approve** sends the mail
    (`mail.approve_draft`), and one click on **Reject** rejects it (`mail.reject_draft`). A toast tells the result.
  - The review of a draft shows the mail. The sanitized HTML shows in the sandboxed frame of a message, and
    each attachment has a download button (`mail.get_pending_draft_attachment`).
  - The recipient gets the HTML as the agent wrote it, and the text part. So a mail with an HTML part also
    shows **Plain text part**, and a notice tells what the frame does not show (`htmlPartNotice`). The notice
    is a warning when the HTML has remote images, or when Asterra cannot show the HTML.
  - **Your decision** has **Approve and send** and **Edit**. A draft that the outbound policy holds
    (`held_by: "policy"`) also has **Approve, and always allow these recipients** (`approve_and_allow`). A
    text tells which addresses the allowlist of the agent gets.
  - A draft that the approval rule holds (`held_by: "mailbox"`) has **Approve always** (`approve_always`).
    It opens a check box for each recipient that waits for the approval (`alwaysChoices`), all selected at
    first. **Approve, and always allow the
    selected recipients** sends the mail and adds those recipients to the approved recipients of the
    sender. It sends `always_recipients` only when the person removed a mark. The toast names the new
    addresses (`approvedText`).
  - **Edit** opens a form with To, Cc, Bcc, Subject and Text. **Send with the changes** sends only the fields
    that the person changed (`edit_and_send`). A form with no change is a normal approval. A notice tells that a
    change of the text removes the formatting of the agent.
  - **Reject** has an optional reason for the agent.
  - After `not_found` or `conflict`, a different decision came first. The view shows the message of the server
    and loads the draft again, and a row goes off the list.
  - A draft that has a decision shows the decision and **History**: each state change with the actor, the time
    and the recipients.
  - **Log** shows for an owner or an admin (`mail.list_draft_log`): each state change of each draft, the newest
    first, with **Load more**. The log has no subject and no text of the mail.
  - The sent copy of an approved message shows the line **Approval**, for example "Written by Commander,
    approved by Jared Wray" (`approvalLine`). With changes, the text is "changed and approved by". The line
    replaces **Sent by**, and its tooltip has the time of the approval.
  - The composer of a person gets `pending_approval` when the person needs an approval in the mailbox. The
    composer closes, and a toast names the people who decide (`pendingSendText`), with **Show** for the
    draft. A person has no outbound policy, so only the rule holds that mail.
- **Admin › General** (`/admin/general`). The first card, **Services**
  ([`ServiceSettingsCard.tsx`](src/features/admin/ServiceSettingsCard.tsx)), turns Mail, Calendar, Chat, Meet and Drive
  on or off (`directory.update_service_settings`). Each service has a line that tells what stops. The save sends only the
  changed services, and the rail follows at once. See [Services that are off](#services-that-are-off).
  The second card is **Feedback** ([`FeedbackSettingsCard.tsx`](src/features/admin/FeedbackSettingsCard.tsx)). An owner or an admin turns feedback on or off (`feedback.update_settings`). The text
  tells that each report goes to the public website of Asterra, and a status line tells if people can send
  feedback. After a save, the card sends the
  `asterra:feedback-changed` event, and the shell asks for `feedback.get_status` again. A member has no General
  section. The third card, **Sessions** ([`SessionSettingsCard.tsx`](src/features/admin/SessionSettingsCard.tsx),
  with the rules of the form in [`sessionSettingsModel.ts`](src/features/admin/sessionSettingsModel.ts)), has the
  absolute limit of a browser session (`directory.update_session_settings`). The card tells that a session ends
  after 30 days without use. **Make each person sign in again after a number of days** shows the field
  **Days from the sign-in** (1 to 365). Without the mark, a session has no absolute limit. The form checks the
  number before the request. **Save session settings** is available only after a change. The fourth card,
  **Passkey sign-in limit** ([`PasskeyLimitCard.tsx`](src/features/admin/PasskeyLimitCard.tsx)), has the number of
  passkey sign-ins that one network can start in one minute (`directory.update_sign_in_settings`, 5 to 1,000). The fifth
  card, **Offline mode** ([`OfflineSettingsCard.tsx`](src/features/admin/OfflineSettingsCard.tsx)), lets people use
  Asterra with no network in the Asterra app (`directory.update_offline_settings`, `"off"` or `"app"`). It is off
  by default. The text tells that a browser never keeps a copy, and that each device deletes its copy at its next
  contact with the server after the change to off. **Save the offline setting** is available only after a change.
  The sixth card, **Version history** ([`VersionSettingsCard.tsx`](src/features/admin/VersionSettingsCard.tsx), with
  the rules of the form in [`versionSettingsModel.ts`](src/features/admin/versionSettingsModel.ts)), sets how long the
  versions of docs and sheets stay (`versions.update_settings`): a number of days, or **No time limit**. Before the save, the
  card tells which versions go away, or that deleted text then stays with no time limit.
  The seventh card, **Suggestions** ([`SuggestionSettings.tsx`](src/features/admin/SuggestionSettings.tsx)), has the default that lets
  agents accept suggestions in docs (`comments.update_settings`). It is off at first. The page of an agent and of a service account
  has **Accept suggestions in docs** (`directory.update_agent_suggestions`): the default, on or off. The change saves at once, and a
  status line tells the result.
- **Admin › Chat** (`/admin/chat`, [`ChatPushCard.tsx`](src/features/admin/ChatPushCard.tsx)). The first
  card, **Device notifications**, turns Web Push on or off for the organization (`chat.update_push_settings`).
  To turn it on, an owner or an admin enters a contact address (`mailto:` or `https:`) and selects **Turn on
  notifications**. The server makes the key pair. The card shows the public key and its date, never the
  private key. **Replace keys** asks for a confirmation, then calls `chat.rotate_push_keys`. While the
  deprecated Worker secrets `VAPID_*` supply the key pair, a notice says so, and **Store in database**
  copies the pair to the database. Each change shows a toast. The second card, **Notification text**, selects
  **Location only** or **Sender and text** (`content`). In this release, only the Asterra app on the desktop
  uses it. **Save notification text** is available only after a change. The room tools follow below the cards.
- **Admin › Mail** (`/admin/mail`, [`MailSettingsCard.tsx`](src/features/admin/MailSettingsCard.tsx)). An
  owner or an admin turns the default of the Screener on or off for each mailbox of a person and each team
  mailbox that follows the default (`mail.update_org_settings`). The second card, **Address format**, turns
  the fill of the address of a new person on or off (on at the start). When it is on, the admin selects the
  format: `ada.lovelace`, `ada` or `alovelace` for Ada Lovelace (`first.last`, `first` or `flast`). Each change
  saves at once, with a toast. The third card, **Approvals**, has the number of days that a pending draft
  waits for a decision (`pending_drafts.expire_days`, 1 to 30). The fourth card, **Auto delete**
  ([`AutoDeleteCard.tsx`](src/features/admin/AutoDeleteCard.tsx), with the rules of the form in
  [`autoDelete.ts`](src/features/mail/autoDelete.ts)), erases old mail in Trash and Spam in each mailbox. It has
  the number of days, and **Let each mailbox choose its own setting**. It saves with **Save auto delete**, because a
  change can erase mail. Before the save, the card tells which mail goes away, or that the choices of the mailboxes
  do not count.
- **Admin › Meet** (`/admin/meet`, [`MeetAdminSection.tsx`](src/features/admin/MeetAdminSection.tsx), with the
  rules of the form in [`meetSettingsModel.ts`](src/features/admin/meetSettingsModel.ts)). An owner or an admin
  saves the Cloudflare Realtime values of Meet (`meet.update_settings`): the App ID and the App Secret of the SFU
  app, and the Key ID and the API token of the TURN key, which is optional. A status line above the cards tells if
  Meet is ready. The first card, **Cloudflare Realtime**, has a part for each pair, with **Required** or
  **Optional** next to its name. The ID and its secret are side by side, in the same columns for the two pairs.
  A saved secret shows a locked field with **Replace** and **Remove**, and "A secret is saved. Asterra never shows
  it again." below it ([`SavedSecret.tsx`](src/features/admin/SavedSecret.tsx)). The API token of Admin › AI uses
  the same field. After **Replace**, **Keep the saved secret** shows the saved secret again. A new ID needs
  its secret, and the form says so before a request. A pair that comes from the Worker secrets names them. The
  second card, **Connection test**, has **Test connection** (`meet.test_connection`). It shows a line for the SFU
  app and a line for the TURN key, and an error of the test shows in this card.
- **Admin › Calendar** (`/admin/calendar`, [`CalendarSettingsCard.tsx`](src/features/admin/CalendarSettingsCard.tsx),
  with the rules of the form in [`calendarSettingsModel.ts`](src/features/admin/calendarSettingsModel.ts)). An owner
  or an admin sets the limit of the attendees that one agent or service account adds to the calendar of one person:
  **Attendees in one hour** and **Attendees in one day** (`calendar.update_org_settings`). The form checks whole
  numbers, the ranges and a day limit that is not less than the hour limit before the request. **Save** is
  available only after a change.
- **Admin › Webhooks** (`/admin/webhooks`, [`WebhooksSection.tsx`](src/features/admin/WebhooksSection.tsx)). An owner
  or an admin sees each POST that Asterra sent to a webhook or an MCP Events subscription in the days of the log, newest
  first (`webhooks.admin_list_deliveries`). A row shows the time, the event, the endpoint, the status (Delivered,
  Retrying or Failed) with the HTTP status or the error, the creator and the duration. **User** keeps the rows of one
  person or agent: the creator of the webhook or its target. **Endpoint** keeps the rows of one endpoint
  (`webhooks.admin_list_endpoints`). The list has the newest 100 endpoints. **Show only this endpoint** in an open
  row sets the filter to the endpoint of that row. **Show** opens a row with the request body and the start of the
  response body, when a capture kept them. A different row tells why it has no bodies.
  The response body is text from the receiver, so the page shows it as plain text only. **Load more** reads the next
  page.
  The **Log settings** card ([`WebhookLogCard.tsx`](src/features/admin/WebhookLogCard.tsx)) has two parts:
  - **Keep the log for** sets the days of the log: Off, 1, 3, 7, 14 or 30 days (`webhooks.update_log_settings`).
    **Save** is available only after a change.
  - **Start capture** keeps the bodies of each POST for the chosen **Duration** (`webhooks.start_capture`). The
    filters of the list set the scope. The endpoint filter wins over the user filter. While the capture runs, the
    card shows its scope and its end, and **Stop capture** (`webhooks.stop_capture`). The capture is not available
    while the log is off.
  - While a capture runs, and for 30 seconds after its end, the list asks for the new rows each 5 seconds
    (`after`). It does not ask while the tab is hidden. New rows go on top, and open rows stay open. The status line
    tells the number of new rows.
- **Mailbox settings** (`/mail/settings`, `/mail/team/<tmb_id>/settings`, `/mail/person/<prn_id>/settings`,
  `/mail/agent/<prn_id>/settings`,
  [`MailboxSettings.tsx`](src/features/mail/MailboxSettings.tsx)). The gear after Refresh in the header of
  Mail is a link to the settings view of the open mailbox. The view replaces the list in the main pane,
  next to the sidebar, so a reload and a deep link stay on it. Its header has a link back to the inbox, the
  title and the search box. The view is a separate chunk. Each section loads and saves on its own, with its
  own error and **Try again**. The shortcuts `c`, `/` and `?` work as in the list, and `u` goes back to the
  inbox.
  - **AI features.** Two check boxes: **Inbox auto labels** (`mail.update_auto_labels` with `enabled`) and
    **Copy button for sign-in codes** (`mail.update_signin_codes`). When the organization has AI or a feature
    off, a notice says so, with a link to Admin › AI for an owner or an admin. Without `mail.modify`, the person
    cannot change them. In the mailbox of a different person, only its owner changes them.
    - When the auto labels are on, their editor comes below the switch
      ([`AutoLabelsEditor.tsx`](src/features/mail/AutoLabelsEditor.tsx)). It has the built-in labels, the
      custom labels with a form to add one (`mail.create_auto_label`, `mail.delete_auto_label`), and a run
      on the recent inbox mail (`mail.run_auto_labels`, first with `dry_run`). Each change saves at once.
      Important has no **Skip the inbox**: Important mail stays in the inbox.
    - This section is the only place that changes the auto labels. The sidebar has no button for them.
  - **Inbox splits.** The label splits in order, each with **Remove**, a list **Add a split** (Important,
    Starred and the user labels), and **Use the default** after a change (`mail.update_inbox_splits`). Without
    `mail.modify`, or in the mailbox of a different person, the section shows why the person cannot change it.
  - **Screener.** A list with three choices (`screener` of `mail.update_mailbox_settings`): follow the
    default of the organization (the choice tells whether it is on now), **On** or **Off**. A choice saves
    at once, with a toast. Links open the Screener and its history. The mailbox of an agent shows text:
    it has no Screener. Without `mail.modify`, the list is disabled.
  - **Auto delete.** A list with three choices (`auto_delete` of `mail.update_mailbox_settings`): follow the
    default of the organization (the choice tells the days), erase after a number of days, or **Off**. It saves
    with **Save auto delete**, and a text before the save tells which mail goes away. When the person cannot
    change it, the section tells the setting that applies and the reason. The lists of Trash and Spam show the
    number of days in a notice while auto delete is on.
  - **Access.** In a shared mailbox, an owner or an admin changes the general access and the members with the parts of
    Admin › Shared mailboxes (`SharedMailboxAccess` and `MembersPart`). A different person sees the members, and what
    each one and everyone in the organization can do. The
    mailbox of an agent shows text: owners and admins can only read it. After each change of the members,
    the shell gets `mail.list_mailboxes` again, so the rights of the person in the open mailbox follow a
    change of the own membership. A person who can no longer read the mailbox goes to the own inbox.
    - In the own mailbox, the person changes the delegates (`mail.list_delegates`, `mail.set_delegate`,
      `mail.remove_delegate`). At first the part says that only the person can use the mailbox.
      **Give access to** selects a person or an agent, with **Read**, **Change** and **Send**, and
      **Give access** adds it. The form selects only **Read** at first. The check boxes of a row change the scopes, and **Remove** asks first.
    - The member editor and the delegate editor are one component with different words
      ([`MailboxAccessEditor.tsx`](src/features/admin/MailboxAccessEditor.tsx)).
    - In the mailbox of a different person, the part tells whose mailbox it is and what the person can do
      in it. The AI switch, the Screener list, auto delete and the signature are read only there: only the owner of
      the mailbox changes them.
  - **Approvals** ([`MailboxApprovals.tsx`](src/features/mail/MailboxApprovals.tsx), with the rows and the
    words in [`sendApproval.ts`](src/features/mail/sendApproval.ts)). The
    [approval rule](../dock/src/mail/README.md#the-approval-rule-of-a-mailbox) of the mailbox. The section
    comes after **Access** in each mailbox, with a link to Mail › Approvals.
    - In the own mailbox, each delegate with **Send** has the check box **Needs approval to send**
      (`requires_approval` of `mail.set_delegate`). With the rule on, the row shows the approved
      recipients of the delegate, each with **Remove**. With no delegate who can send, the part says so.
    - In a shared mailbox, each member with **Send** has the same check box and the same list
      (`directory.add_team_mailbox_member`). An owner or an admin changes them, here or on the card of the
      mailbox in Admin › Shared mailboxes. A member reads them.
    - In the mailbox of a different person, the part tells the delegate the own rule and the own approved
      recipients (`send_approval` of `mail.get_mailbox_settings`, `ownRuleText`).
    - In the mailbox of an agent, an owner or an admin changes the rule of the agent
      (`directory.update_agent_mail_approval`): the check box **A person must approve the mail of
      <agent>**, **Approved recipients** with a field to add an address, and **People who get a copy**
      with a list of the people of the organization. Each change saves at once, with a toast.
    - A change of a check box or a list is one call, and the part loads the stored state again after it.
  - **Default address.** The address that a new message in this mailbox comes from: a list of the
    addresses that the person can send from (`fromOptions`), and **Save** (`default_from` of
    `mail.update_settings`). It is a setting of the person, so each member of a shared mailbox has their
    own. At first it is the address of the mailbox. `defaultFromId` in `mailboxNav.ts` decides the current
    value, as for the composer. So the section shows **Loading…** until the list of the mailboxes is
    there. When the saved address can no longer send, the list shows the address of the mailbox, and
    **Save** removes the saved address. The mailbox of an agent, and a shared mailbox without
    `mail.send`, show text and no list. The shell keeps the mail settings of the person
    (`useMailSettings`), so they stay when the mailbox changes.
  - **Signature.** Plain text, at most 2,000 characters, with a counter
    (`mail.update_mailbox_settings`). The members of a shared mailbox share it. Without `mail.modify`,
    the field is read only. After a save, the next draft has the new signature. The mail app reads the
    signature again when the window gets the focus. While the field has text that is not saved, the
    browser asks before it closes or reloads the tab. A link in the app does not ask.
- **Shared mailboxes.** The UI name of a team mailbox, on the Admin page.
  - The card of a shared mailbox has **Aliases** (`MailboxAliases.tsx`) under the name. A box shows the
    extra addresses of the mailbox. Each address has a **Remove** button (with a confirmation). A form to
    add an address is in the same box, under a line (`panel-form-divided`, as in the member editor). The
    part uses `directory.list_mailbox_aliases`, `directory.add_mailbox_alias` and
    `directory.remove_mailbox_alias`. As in the New member form, the admin types the part before `@` and
    selects a saved domain from a list (`directory.list_mail_domains`). The list selects the domain of the
    primary address of the mailbox first (`defaultMailDomain`). With no saved domain, the form is disabled,
    and a hint tells the admin to add a domain in Admin › Email domains. The form checks the address with
    `AliasAddress` before the call. An error of the add shows in the form. The field and the list refer to
    it (`aria-describedby`), and the field has `aria-invalid`. An error of the load shows above the list
    with **Try again**. If only the domains do not load, the aliases show, and the form shows the error as
    an alert with its own **Try again**. The list and the button stay disabled until the domains load. At
    the limit, the field, the list and the button are disabled.
  - A team mailbox has its own paths (`/mail/team/<tmb_id>/…`), so a deep link and a reload stay in
    it. Each mail call of its views sends `mailbox_id`. Search, labels and the composer use the
    same mailbox.
  - The shell keeps the list of mailboxes and gets it again on window focus and when the page
    changes, for example from Admin to Mail. Each mailbox has its
    own mail app (a React key), so the data of one mailbox never shows in a different one.
  - In a team mailbox, the From of the composer starts with the address of the team mailbox, unless the
    person saved a different default address for it. A reply leaves out the team address, not the
    address of the person.
  - A sent message shows **Sent by** and the member (`sent_by`). No sender shows as "me", because
    more than one person sends from the address.
  - The views follow the scopes of the membership (`scopes` of `mail.list_mailboxes`, `mailboxRights` in
    `mailboxNav.ts`). Without `mail.modify`, the views show no action that changes the mailbox, and an
    open conversation stays unread. Without `mail.send`, they show no **Compose**, **Reply** or
    **Forward**. A notice above the list says what the person cannot do (`rightsNotice`). A mailbox
    without `mail.read` has no row in the sidebar. A mailbox that is not in the list yet hides no action:
    the server refuses a call without its scope.
  - A person who is not a member gets the error from the server in the list, for example after an
    admin removed the access.
- **Mailboxes of people.** A person can let other people use the own mailbox, in its settings view. The
  sidebar of a delegate then shows a row for that mailbox (`mail.list_mailboxes`, kind `delegated`), with
  the name of its owner and the icon of a person.
  - The mailbox has its own paths (`/mail/person/<prn_id>/…`). A person and an agent both have a `prn_`
    id, so `routes.ts` keeps the ids that name the mailbox of a person (`markPersonMailboxes`). The list
    of the mailboxes adds them, and so does a `/mail/person/…` path. The list also removes an id that it
    shows as the mailbox of an agent. `mailboxKindOf` gives the kind of a mailbox id for the paths and the
    views.
  - The views follow the scopes of the grant, as for a shared mailbox (`mailboxRights`). The notice above
    the list says what the person cannot do, and that the owner of the mailbox sets it.
  - A sent message shows **Sent by** and the person who sent it, as in a shared mailbox.
  - The settings view does not show the editor of the auto labels: only the owner of the mailbox changes them.
  - The From of the composer lists the mailbox when the grant has `mail.send`.
- **Agent mailboxes.** An owner or an admin can read the mailbox of each agent. The sidebar then
  shows a row for each agent (`mail.list_mailboxes`, kind `agent`).
  - The row of an agent has the agent icon. The row of a service account (`service`) has the settings
    icon, as in Admin › Members.
  - An agent mailbox path with the own id of the person goes to the same view under `/mail/…`
    (`ownMailboxPath`), because the server treats that id as the own mailbox.
  - The mailbox of an agent has its own paths (`/mail/agent/<prn_id>/…`). A `prn_` id that does not
    name the mailbox of a person tells the app that the mailbox is read only (`isAgentMailbox` in
    `routes.ts`, `useReadOnlyMailbox`).
  - A notice above the list says that the mailbox is read only and that the audit log records the lists
    and the conversations that the person opens.
  - The views show no Compose button, no select boxes, no toolbar actions, no star control, no label
    changes and no Reply or Forward. The shortcuts `e`, `#`, `s`, `l`, `x`, `c` and `r` do nothing.
  - An open thread stays unread: the app does not mark it as read, so the agent still finds its new
    mail. The server refuses each change and each send in the mailbox of an agent.
  - **Admin › Members** has a **Read the mail of …** link on the page of each agent.
    Only an owner or an admin sees the link. A sponsor who is a member does not see it.
- **Admin** (`/admin/<section>`). A side navigation selects one section at a time. Each section has
  its own path, so a deep link and a reload open the same section.
  - Owners and admins see four sections. A member who sponsors an agent sees only **Your agents**.
    **Your agents** is the Members section, and it lists only the agents of that member.
    A member who opens a section for owners and admins sees a notice and not the section.
  - `/admin/agents` redirects to `/admin/members`. People and agents share that section.
  - `/admin` shows the first section that the person can use. The page then replaces the path with
    the path of that section.
  - The page loads the directory at the start. It loads again when the page of a member opens, when
    the window gets focus, and when the tab becomes visible. A failed refresh keeps the list. The directory
    stays when the section changes. Each section starts at its top. The page has no link back to
    Mail: the rail links to each product.
  - At 900px and below, the navigation is part of the drawer of the shell, as in Mail and Drive.
  - Each section is a column of 960px at most. A section starts with a muted line of text. Its lists
    and its forms are in cards on the surface (`.panel-card`). A table in a card shows as list rows.
  - **Members** (`members`) lists each person, agent and service account as a row in a list.
    Each row is a link to the page of that member (`/admin/members/<prn_id>`, `MemberPage.tsx`).
    The list and the page of a member show the same avatar and chips (`MemberIdentity.tsx`).
    - The page of a member has its own path, so a deep link and a reload open the same member.
      The header row shows a back link, the icon of the kind and the name. The sidebar keeps **Members** active.
    - The page starts with a summary: the avatar, the name, the address and the chips.
      Each part of the member follows in its own card on the surface.
    - A part with a list has its title and a muted line above a box on the canvas color. The list is in the box.
      The muted line says what the part is for.
    - The page loads the directory again when it opens, and each part loads its own data.
      The page starts at its top and gets the focus.
    - The back link and the back button of the browser go to the list. The filter of the list stays,
      and the row of the member gets the focus.
    - The page shows only a member that the list shows. For a different id, for example a deleted account,
      the page shows a notice and a link to the list.
    - After **Delete**, the page goes back to the list.
    A policy choice that is not saved shows a status line. The chip keeps the saved policy.
    A person shows initials in the avatar. An agent shows the agent icon. A service account shows the settings icon.
    The chips show the role of a person, or **Agent** or **Service account** and the outbound policy.
    The buttons **All**, **People**, **Agents** and **Service accounts** above the list keep one kind, with the count of each kind (`aria-pressed`).
    People come first, then agents, then service accounts.
    An archived account has an **Archived** chip. Your name shows **(you)**.
    A banner above the list shows the full URL of `/mcp`, with a copy button.
    OAuth is the main way to add an agent. The client needs only this URL.
    A member who sponsors an agent sees only those agents. The section title is then **Your agents**.
    That member does not get the forms that change an account.
    - **New member**, above the list, opens a dialog for an owner or an admin.
      The kinds are Person, Agent and Service account, with one line that says what each kind is for.
      The address is a mailbox name in a field and an email domain in a list. The list holds the saved
      domains of Admin › Email domains (`directory.list_mail_domains`). It starts on the domain of the
      admin, or on the first domain if that domain is not saved (`memberAddress.ts`). The create button
      stays off until the list loads. With no saved domain, a hint tells the admin to add one.
      When the address format of Admin › Mail is on (`mail.get_org_settings`), the mailbox name of a person
      follows the display name in that format (`addressLocalPart` in `packages/contracts`). The fill stops when
      the admin types a different mailbox name. After the admin clears the field, the next change of the display
      name fills it again. The field does not fill at the moment it becomes empty. The form does
      not fill the name of an agent or a service account. If the settings do not load, the admin types the name.
      The form checks the address 300 ms after the last change (`directory.check_address`, `addressToCheck` in
      `memberAddress.ts`), and ignores a result for an earlier address. A live line under the field shows
      **Checking…**, then green text that the address is available, or red text with the reason from the
      server. The line keeps the height of one line in each state, also when it is empty. The dialog is in the
      middle of the screen, so a line that grows or shrinks would move the whole dialog while the admin types.
      If the check says that the address is not available, the create shows that message and does not
      send. The check is advice only: the create can still fail if a different request takes the address first.
      A new agent gets no API token. A toast tells the admin to connect an app with OAuth, or to open the agent to add a token.
      A new person gets no API token. **First sign-in** has two choices. **Invite link** is the default: after
      the create, the link shows once, with a copy button, its end and a warning to send it to the person
      only. **Set a password** shows the **First password** field, and a toast tells the admin to give the
      first password to the person.
      The person can create tokens in Settings after the sign-in.
      A service account (`directory.create_service_account`) gets a name, an address, a description and a sponsor, and no API token.
      A toast tells the admin to open it to add an API token.
      An agent (`directory.create_principal`) gets a name, an address and a sponsor. Its API tokens and its connections only prove its identity.
      The form has no scopes and no control for where a new agent or service account can act. A line tells that it reaches its own mailbox and its own drive, and a shared mailbox, a shared drive or a room after a member adds it there, and that the settings of each one decide what it can do.
      A person without a first password gets an invite link (`directory.create_principal` without `password`).
      An archived person cannot be a sponsor.
      The dialog shows the banner when Agent is selected.
    - **Name and role**, or **Name and sponsor**, is the first part of the page of a member.
      It saves with `directory.update_principal` and sends only the fields that changed.
      **Save** stays off while nothing changed.
      The role control is off for you and for the owner.
      An admin has no form for the owner.
      The page says that only the owner can change that account.
    - **Reset sign-in** is a part of the page of each other person.
      It sets a new password (`account.set_password`).
      **New invite link** makes a link for a person who did not set a password yet (`directory.create_invite`),
      and shows it once. The new link replaces the earlier link. For a person with a password, the error of
      the server shows.
      It can also turn off two-step verification (`account.disable_totp`) after a confirmation.
      **Passkeys and security keys** lists the passkeys of the person. **Remove** (`account.remove_passkey`) asks for a confirmation.
      The owner and you have no **Reset sign-in** part.
    - **Account** is a part of the page of each member, except the owner and you (`MemberAccount.tsx`).
      **Archive** asks for a confirmation, then calls `directory.archive_principal`.
      **Restore** calls `directory.restore_principal` and needs no confirmation.
      **Delete** asks for a confirmation, then calls `directory.delete_principal`.
      The confirmation says that delete cannot be undone.
      For a person who sponsors agents, the dialog names the agents.
      It tells the admin to give each agent a different sponsor first, or to archive or delete the agent.
    - The page of an agent and the page of a service account share **Access** (`directory.get_member_access`, `MemberAccess.tsx`): a read-only summary. Each shared mailbox, room and shared drive decides what the account can do there, and an API token, an OAuth connection or a token only proves its identity. The page has no permissions editor.
      An owner or an admin also sees **Access** on the page of a person (`PersonAccess` in `MemberPage.tsx`).
      An owner or an admin sees **Aliases** (`MailboxAliases.tsx`) on the page of each member that they can change: the aliases of the own mailbox of that member, as on the card of a shared mailbox.
      An admin does not see **Aliases** on the page of the owner. The page says "Only the owner can change this account."
      It shows the team mailboxes, the shared drives and the public rooms (**Open chat rooms**).
      It does not show account scopes, tokens, private rooms, direct messages or items that others shared with the person.
      **Own mailbox, own drive and organization** says that the person can do each thing there, and that the role of the person decides the actions for the organization.
      Each token of a person keeps its own scopes. The person picks them in **Settings › API tokens**.
      The rows come from `admin/accessSummary.ts`: each team mailbox with what the membership allows ("Can read and send"), each shared drive and each item shared directly with the role, and each room with its kind and role. A direct message shows the name of its other member (`peer_name`, `admin/roomLabel.ts`).
      Each row links to the place where a person changes the access, when the person who looks can open it: **Admin › Shared mailboxes** and **Admin › Shared drives** for an owner or an admin, the shared drive for a different person, a public room, and an item of the own drive of the person who looks. A private room and a direct message get no link.
      **Own mailbox, own drive and organization** shows the account scopes as one short row for each product (`accountScopes`): the mailbox with its address, the drive, Chat, the webhooks of an agent, the directory and the account. A row tells what the account can do there ("Can read, change and send"), or "Can do nothing". When the account holds fewer than its kind, a line tells that it is an account from before memberships decided its access, and that the limit applies only there.
      **Live API tokens** show last. The list of live API tokens of an agent does not show the apps that connect with OAuth.
      A create, a rotation or a revoke of a token, and an approval of a member request, load the access again (`admin/useMemberAccess.ts`). The page ignores the answer of a read that is older than its newest read.
    - The page of an agent and the page of a service account also share **Requests** (`chat.list_member_requests` and `drive.list_share_requests`, each with `principal_id`, `AccountRequests.tsx`), above **Access**.
      An agent cannot add an agent or a service account to a room, or share a Drive item with it. It asks, and a person who manages the account decides.
      A row of a member request has the text "<the agent that asked> asks to add this account to <room>", what the account can do in the room after an approval, and the time.
      A row of a share request has the text "<the agent that asked> asks to share “<item>” with this account", what the account can do with the item after an approval (view or edit), and the time.
      The rows of member requests come first. If one of the two lists does not load, the part shows the error.
      Each row has **Approve** and **Deny**, with the buttons, the toasts and the rules of the [Activity](#activity) page (`chat/RequestActions.tsx`).
      An approval loads the access again, so **Access** shows the new room or the new item. An approval changes nothing on the account.
      The part shows nothing when the account has no request. It shows a line while the requests load, and an error with **Try again**.
    - The page of a service account has these parts, for an owner or an admin only:
      **Name, description and sponsor** (`directory.update_principal`, with `description`).
      The creation time, the creator and the sponsor.
      The outbound policy.
      **API tokens of …**: the API token manager, with a lifetime of 90 days first, and the creator and the revoker of each token.
      The token form has a label, a description and a lifetime, and no scopes (`scopesFrom="account"`). A token row shows no scopes.
      **Requests**, when the account has a member request or a share request.
      **Access**.
      **Activity** (`directory.list_service_account_activity`): a table of the newest entries, a filter for one token, **Refresh** and **Load more**.
      The surface `system` shows as "Asterra", for example for the notice before a token ends. The surface `member` shows as "Member change".
      A create, a rotation or a revoke of a token, and an approval of a request, load the access and the activity again.
      Each part shows its loading, empty and error states, and an error has **Try again**.
    - The page of an agent or a service account has **Mail approvals** after the outbound policy
      (`MailApprovalPart` in `AgentDetails.tsx`): the same part as the **Approvals** section of the mailbox
      of the agent. The sponsor of an agent changes the rule here.
    - The page of an agent also has the outbound policy, the connected apps, the webhooks, the API tokens, **Requests** (when the agent has a member request or a share request) and **Access**.
      The sponsor, an owner or an admin sees the page. An agent can never change its own policy or access.
      The policy sets the mail recipients and the webhook hosts (`directory.update_agent_policy`).
      **Apps connected as …** uses `oauth.list_grants` and Revoke (`oauth.revoke_grant`).
      A connection has the permissions of the agent, so a row shows no scopes.
      **API tokens of …**: the token form has a label, a description and a lifetime, and no scopes (`scopesFrom="agent"`). A token row shows no scopes.
      **Webhooks of …** shows one row for each webhook that gets an event of the agent, and one row for each other webhook that the agent owns (`webhookRows`).
      The rows come from `mail.list_webhook_subscriptions`, `chat.list_webhook_subscriptions` and `drive.list_webhook_subscriptions`, and from `webhooks.list_endpoints` with the id of the agent.
      Each row names the owner of the webhook (`ownerLine`): "Owner: You", the name of the agent, or the name of a different person. The row also names the creator when the creator is not the owner.
      A row tells the number of the events of a different target ("Also sends 2 events of different targets."), from `subscription_count`. So a webhook of the agent for a shared mailbox does not show as a webhook with no events.
      **Edit events** opens a dialog with a check box for each mail, chat and drive event.
      The mail events include the five `mail.draft.*` events: they tell the outcome of mail that waits for an approval.
      The page does not offer Calendar (`AGENT_WEBHOOK_DOMAINS`): a calendar subscription is for the calendar of its creator only.
      The sponsor also gets the own webhooks that have no event (`webhooks.list_endpoints`, `subscription_count`), so the sponsor can delete them.
      A save calls the create operation for each new check mark and the delete operation for each removed one.
      The **Messages** menu of Chat starts with **Direct messages, mentions and followed threads** for an agent.
      An owner or an admin who is not the sponsor cannot change it, because a different filter adds a subscription.
      Only the sponsor sees **Add webhook**. It always creates a new webhook for the agent, with the agent as the owner (`owner_id`). It has no menu of the webhooks that the sponsor already has.
      The dialog tells that the agent is the owner, and that the webhook gets only the selected events of the agent.
      The agent then sees the webhook in its own list, and can change or delete it.
      **Give to …** shows on a webhook that the sponsor created and owns. It makes the agent the owner (`webhooks.update_endpoint`), after a dialog that tells what the agent then sees.
      A new webhook asks for the URL, an optional label, an optional auth key and the signature form, then the events.
      The signature form is Standard Webhooks or the form of Stripe (`signature_scheme`).
      The dialog of the signing secret names the form. The page does not show or change the form of a webhook that exists: use `webhooks.update_endpoint`.
      The signing secret shows once. A custom header is set with `webhooks.create_endpoint`.
      The dialog of the signing secret has **Send a test POST**. It calls `webhooks.test_endpoint` and shows the answer of the receiver under the button (`testResultText`).
      The creator of an active webhook sees **Send test** and **New secret** on its row. **Send test** shows the answer in a toast.
      **New secret** asks first. A check box stops the old secret at once. Without it, the old secret also signs for 24 hours (`webhooks.rotate_secret`).
      While an old secret still signs, the dialog has no check box: the server refuses a second overlap, so the new secret is the only one that signs.
      Then the dialog of the signing secret shows the new secret, with the end of the old one. The row shows that end too.
      The sponsor can delete a webhook that the sponsor created. The sponsor, an owner and an admin can delete a webhook that the agent owns. The dialog names the owner, and the events of a different target that stop too.
      An endpoint with no events stays in the list, so the sponsor can delete it.
      Settings does not list webhooks.
      At 500px and below, the buttons of a row are one above the other.
      Chat has the menu **Messages**. **Each message** sends each message of the agent.
      **Direct messages, mentions and followed threads** sends only the messages for the agent.
      The menu starts with the second choice. A different choice deletes each saved chat subscription and creates it again.
      The list shows that choice after the events.
      An owner or an admin can clear an event, but cannot add one. Only the creator of a webhook can add an event, and the dialog names the creator.
      The Last delivery column shows a dash for the webhook of a different person, because only its creator and its owner see its deliveries. A webhook that the agent owns shows its last delivery.
      A shared mailbox card and a shared drive card name the owner too. They show the last delivery and **Delete** for a webhook of an agent that the person manages (`managesWebhook`).
      An owner or an admin also gets **Read the mail of …**.
      A sponsor who is a member does not see that link.
  - **Shared mailboxes** (`shared-mailboxes`). The UI name of a team mailbox. Owners and admins see
    one card for each shared mailbox (`AdminCard`). The card shows the name,
    the address, the number of members, and **Everyone in the organization** for an open mailbox. A click opens the card and shows these parts:
    - **Display name**, a form that changes the name (`directory.update_team_mailbox`). The address
      cannot change. **Save name** is off while the name is the same.
    - **General access** (`SharedMailboxAccess.tsx`, `directory.set_team_mailbox_access`): **Only members**, or
      **Everyone in the organization** with **Read**, **Change** and **Send**. It is the `AccessControl` of a shared
      drive. The first choice of everyone selects **Read** only. One scope stays: **Only members** takes the access away.
      A line tells that a person who is not a member sends with no approval, and that an agent cannot send with this
      access.
    - **Members of …**, a list of the members with a **Remove** button for each member, with a
      confirmation (`directory.remove_team_mailbox_member`). A control below the list adds a member
      (`directory.add_team_mailbox_member`).
      - The column **Can** has three check boxes for each member: **Read** (`mail.read`), **Change**
        (`mail.modify`) and **Send** (`mail.send`). A click saves at once
        (`directory.add_team_mailbox_member` with `scopes`). The last check box of a member is off: a
        member keeps one scope, and **Remove** takes the access away (`toggleMemberScope` in
        `mailboxScopes.ts`).
      - **The new member can** has the same three check boxes for a new member. Each one is on at the start.
      - The rule is the same for a person, an agent and a service account: the membership alone decides.
        The toast names what the member can do now.
    - **Mail approvals**, the approval rule of each member who can send, also through the general access (`SenderApprovalList` in
      `MailboxApprovals.tsx`, with `directory.add_team_mailbox_member` and `requires_approval` and
      `approved_recipients`). It is the same part as **Approvals** in the settings of the mailbox in Mail.
      An owner or an admin sets the rule here also when they are not a member of the mailbox.
    - **Webhooks of …**, each webhook that gets the mail event of the shared mailbox (`mail.list_webhook_subscriptions`).
      **Edit events** opens the check box of that event. An owner or an admin can clear it
      (`mail.delete_webhook_subscription`), for example when the mailbox reaches its limit of active subscriptions.
      A member creates a webhook with the API.
    - **New shared mailbox**, above the cards, opens a dialog with a name, an address and the first
      members (`directory.create_team_mailbox`). As in the New member form, the admin types the part
      before `@` and selects a saved domain from a list (`directory.list_mail_domains`).
    - The lists of new members do not offer an archived account.
  - **Shared drives** (`shared-drives`). Owners and admins see one card for each shared drive of the
    organization (`drive.list_shared_drives` with `all: "true"`). The card shows the name, the role
    of the person in the drive, **Everyone in the organization** for a drive that is open to each person, and the
    number of members. A click opens the card and shows four parts:
    - **Name**, a form that changes the name (`drive.update_shared_drive`).
    - **Members of …**, a table of the members (`drive.get_shared_drive`). Each row has a role menu
      (`drive.add_shared_drive_members`, which also changes a role) and a **Remove** button, with a
      confirmation (`drive.remove_shared_drive_member`). A form below the table adds a person or an
      agent with a role. The role menu of an agent has no Manager entry. For an agent or a service
      account, the form tells that the role alone decides what the account can do in the drive
      (`AGENT_ROLE_HINT`). The toast of an add or a role change names the new role. The role menu sends no
      call for the role that the member has.
    - **General access**, above that table (`drive.set_shared_drive_access`): **Only members**, or **Everyone in the
      organization** as Viewer, Commenter or Editor. The part is `AccessControl` (`lib/AccessControl.tsx`). The share
      dialog, a shared mailbox and a chat room use it too. Each screen that opens a thing to everyone in the organization must use it, so the choices
      and the words are the same. A change applies at once. Two check boxes, **Agents also have this access** and
      **Service accounts also have this access**, are off at first.
    - **Webhooks of …**, each webhook that gets a drive event of that drive (`drive.list_webhook_subscriptions`).
      **Edit events** opens the check boxes of the drive events. An owner or an admin can clear an event
      (`drive.delete_webhook_subscription`). A member creates a webhook with the API.
    - **Delete …**, a button with a confirmation (`drive.delete_shared_drive`). The server refuses
      this while the drive holds an item, and the dialog shows that error.
    - The controls of the only manager are off, because a shared drive always keeps one manager. The
      row shows that reason as text, and the controls refer to it (`aria-describedby`). The
      server has the last word, and the table shows its error.
    - **New shared drive**, above the cards, opens a dialog with a name and the first members, each
      with a role (`drive.create_shared_drive`). The person who creates the drive starts as a
      manager, and can clear that check box. The dialog refuses a list with no person as a manager.
    - The lists of new members do not offer an archived account.
    - The card and the Members dialog of Drive use the same parts
      ([`SharedDriveMembers.tsx`](src/features/drive/SharedDriveMembers.tsx)).
  - **Email domains** (`domains`) lists the saved domains and provides Add and Remove controls.
    Changes take effect without a new deployment. A confirmation precedes removal.
    The server refuses removal of a domain with mailboxes.
    The page explains the separate Cloudflare email and DNS steps. Members and agents cannot change these settings.
- **Profile** (`/people/<principal_id>`, [`ProfilePage.tsx`](src/features/people/ProfilePage.tsx)).
  The profile of a person or an agent is a page of the workspace, not a part of Chat. The page has the
  rail and no sidebar of a product, so no product link of the rail has `aria-current`. The page shows the
  avatar, the name, the handle, the address, the role in the organization or the sponsor of an agent,
  and the date of the account.
  - A mention in a message, the name of an author, the sponsor of an agent and **Profile and status**
    in the account menu link here.
  - **Send a direct message** opens the direct message with that principal (`chat.open_dm`). The
    page then goes to that direct message in Chat. An archived principal and the own profile have no
    such button.
  - The profile shows the presence and the custom status of the principal, as Chat does. The own
    profile has **Set status**: status text, an emoji, and an optional end time.
  - The page reads its principal, and the sponsor of an agent, by their ids
    (`directory.get_principals`). While the read runs, the page shows "Loading…". When the read fails,
    or the directory does not have the principal, the page tells so. When only the read of the sponsor
    fails, the page shows the agent, and tells that the sponsor did not load.
  - The old path in Chat (`/chat/people/<principal_id>`) is not a route. It shows "Page not found".
- **Connect an agent** (`/connect/<oar_id>`). `/oauth/authorize` sends the browser of a person here
  for the request of an MCP client. A person who is not signed in signs in first, and then sees the
  same page. The page loads the request (`oauth.get_authorization`) and shows the client name, the
  host that gets the access, and a warning that Asterra does not check the name.
  - An owner or an admin can create a new agent: the name and the address come from the client name
    and the first mail domain, and the person can change them. A person can also select an agent
    that they sponsor (each agent, for an admin). The list does not offer an archived agent.
  - The page has no scopes: a connection only proves the identity of the agent. A line tells that a new
    agent reaches its own mailbox and its own drive, and a shared mailbox, a shared drive or a room after
    a member adds it there, or that the app acts as the agent that exists. It also tells that the settings
    of each mailbox, room and drive decide what the app can do, and that the Access part of the agent
    lists them.
  - **Approve and connect** (`oauth.approve_authorization`) and **Deny** (`oauth.deny_authorization`)
    send the browser to the `redirect_to` of the result. A member who cannot approve sees only Deny.
  - An expired or decided request shows a message to start again in the app.
  - The page shows one card in the center, on the surface, as the sign-in page does.
- **Settings** (`/settings/<section>`). A side navigation selects one section at a time, as in Admin.
  Each section has its own path, so a deep link and a reload open the same section.
  - The sections are:
    - **Account** (`account`): your name, your address, your role, the scopes of this session, offline mode on
      this device (in the Asterra app only, see [Offline mode](#offline-mode)), and sign out.
    - **Notifications** (`notifications`): the chat notifications.
    - **Security** (`security`): your password and two-step verification.
    - **API tokens** (`api-keys`): your API tokens (list, create, rotate, revoke).
      In each API token manager, **Create token** at the top right opens a dialog with the token form, as **Add webhook** does.
      Each token that is not revoked has **Revoke** in its row, and a token that works also has **Rotate**.
  - `/settings` shows **Account**. The page then replaces the path with the path of that section.
  - Each section starts at its top. At 900px and below, the navigation is part of the drawer of the
    shell, as in Admin. The sidebar of Admin and the sidebar of Settings use one component
    (`shell/SectionSidebar.tsx`).
  - Settings does not list webhooks. A new password
  (`account.set_password`) ends your sessions on other browsers. A new token can hold only the scopes
  of the session. A new token does not get `account.keys`, `directory.write`, `mail.share`, `mail.webhooks`, `chat.webhooks`, `drive.webhooks`, `calendar.webhooks` or `webhooks.read`
  unless the person selects them. A new token has a label, an optional description and a lifetime: 1, 7,
  30, 90 or 180 days, a custom last day (from tomorrow to 729 days), or Never (`settings/ttl.ts`).
  The list shows the end of each token, and **Expired** or **Revoked**. The secret dialog shows the end.
  A live token that ends within seven days shows **Expires soon** (`expiresSoon` of `settings/ttl.ts`).
  - **Rotate** on each live token (`account.rotate_api_key`) opens a dialog with **The old secret stops**:
    Now, In 15 minutes, In 1 hour (first) or In 24 hours. The secret dialog shows the new secret and the
    end of the old one. During the overlap, the row shows "Old secret works until …" and **Stop old secret
    now** (`account.end_api_key_rotation`). After a rotation, the row shows "Rotated … by …".
  - Each section is a column of 960px at most, as in Admin. The header row shows the name and the icon
    of the section. Each part has a heading and a short muted line, and its content is in a card on
    the surface. **Account** starts with a muted line in place of a heading. The account shows as rows
    with the name at the left and the value at the right. A token shows its label above its scopes.
    At 1100px and below, the table of tokens has no Created and Last used columns.
  - A change to your own two-step verification asks for your current password, because the server
    needs it from a browser session. On the setup page, the two-step step uses the password that the
    owner just typed. A change of your password does not ask for the current password.
  - A person without a password (after the upgrade to passwords) sees **Set a password** in
    **Security**. Until they set one, a notice shows at the top of each other page. The link of the
    notice opens **Security**.
  - **Passkeys and security keys.** The card in **Security** lists your passkeys with the time of the last sign-in, and
    tells which ones are physical security keys. **Add passkey** and **Add security key** ask for a name and your current
    password, and then the browser makes the passkey. For a security key, the browser asks for the key and not for this
    device (`authenticatorAttachment` and `hints`). **Rename** changes the name (`account.rename_passkey`).
    **Remove** asks for a confirmation, and ends your sessions on other browsers. The code is in
    [`Passkeys.tsx`](src/features/settings/Passkeys.tsx).
  - **Two-step verification.** A click on **Set up two-step verification** calls
    `account.create_totp_secret` and shows the secret as a QR code (black on white in both themes)
    and as text, at the right of the code or below it. A correct code from the app (`account.enable_totp`) turns it on. **Turn off**
    (`account.disable_totp`) asks for a confirmation first. The secret comes from a click, not from
    an effect, because each request replaces the waiting secret on the server.
- **Drive** (`/drive`). A sidebar with the **New** menu, the views and the storage in use, an item
  list, and dialogs. Drive is a separate chunk, which loads when a Drive page first shows.
  - The views are My Drive, Shared with me, Recent, Starred, Trash and the search results
    (`drive.list_items`). A folder has its own path with the drive of the item
    (`/drive/folders/<prn_id>/<itm_id>`), so one link works for the owner and for each person with access.
  - The list shows the name with an icon for the kind, the owner (in Shared with me and Starred),
    the last change and the size. A folder view sorts by the name or by the last change. "More" loads
    the next page. The list has loading, empty and error states. The error state has "Try again".
  - The rows of the list have no lines between them. A row has a fill under the pointer and when it
    is selected. The icon of the kind is on a tile. Each row shows its star, as in the Mail list.
  - The header row starts with the icon of the view. A folder view shows the path of the folder
    (`drive.get_item`): the folders above are quiet links, and the folder on screen is the title.
    The first entry is "My Drive" in the own drive, and "Shared with me" in the drive of somebody
    else. In a folder of somebody else, a chip shows "View only" or "You can edit". The path is
    always one line: the folders above get shorter first. At 600px and below, the header row shows
    only the folder on screen, after an **Up** link to the folder above.
  - **New** creates a folder, uploads files, and creates a doc or a sheet, which opens in its editor.
    In a folder of somebody else, New works only with the editor role. From each view that is not a
    folder, the new item goes to the root of the own drive.
  - An upload refuses a file larger than `DRIVE_LIMITS.uploadBytes` (1 GB) before it reads the file.
    Files upload one at a time (`uploadFile` in [`lib/upload.ts`](src/lib/upload.ts), see
    [Uploads](#uploads)). During an upload, a card at the bottom right shows the name and the size of
    the file, the bytes that went out, a bar of these bytes, and the count of files. Files that the
    person adds during an upload go into the same queue, and the count includes them. At the end, a
    toast gives the number of files and, when they went to one folder, the name of that folder.
    - The bar changes at each whole percent, so a large file does not render the page for each event.
    - The status line for a screen reader tells only the count of files, not each change of the bytes.
      The bar has the name of the file.
    - The X of the card cancels the file that uploads now: the server removes its parts, and the next
      file starts. When more files wait, **Cancel all** also removes them from the queue. A cancelled
      file gets no toast. When the server made the file before the stop arrived, the file goes to the
      trash. The queue is in [`uploadQueue.ts`](src/features/drive/uploadQueue.ts).
  - Files that the person drags from the computer upload where they drop (`uploadFile`):
    - A folder row takes the files when the person is its owner or an editor. The row gets a fill and
      a line around it.
    - Each other part of the list sends the files to the folder of New: the folder on screen, or the
      root of the own drive from Recent, Starred, Shared with me and the search results. The list
      then gets a dashed line. The trash and a folder that the person can only view take no files.
    - During the drag, a hint at the bottom of the list gives the name of the folder that gets the files.
    - A folder in the drop does not upload, and a toast tells the person to drop its files. The other
      files of the drop upload.
    - The listeners are on the window. A drop on a part of the page that takes no files does nothing,
      so the browser does not open the file in place of the app.
    - The drop is for a pointer only. New › File upload does the same with the keyboard.
  - A folder, a doc and a sheet open as links. A file opens a preview. The preview is a dialog that
    fills the window, with a blur of the page behind it: the name and **Close** at the top, the file
    in the center, and the details and **Download** at the bottom. A PNG, JPEG, GIF or WebP image
    shows from its `/dl/` path (`driveDownloadPath`), and text shows as plain text. Each other type
    shows a card with no preview. The content of a file never goes into the page as HTML.
    - The server sends a picture inline only when it found a raster picture in the bytes. When the
      picture does not load, the dialog says so and offers **Download**.
    - A picture over `DRIVE_LIMITS.fileBytes` (10 MB) shows the card with no preview, because the
      dialog would load all of it.
    - Text of 1 MB at most loads with `drive.download_file` as base64. The server refuses a file over
      10 MiB in one answer, so the app never gets a larger file as base64.
    - Round Previous and Next buttons at the left and right edges show the other files of the list
      in the same dialog. On a phone (600px and below), Previous, Download and Next are in one row at
      the bottom, with Download in the center. The Left and Right arrow keys do the same. The order is the order of the
      list (`previewNeighbors` in [`model.ts`](src/features/drive/model.ts)). The preview skips
      folders, docs and sheets, because they open in their own pages. The first file has no
      Previous button, and the last file has no Next button.
    - When the Previous or Next button that had the focus goes away, the focus goes to the other
      button. A hidden status line gives the name and the position of the file, for example
      "IMG_4942.jpg, file 3 of 8".
  - The More menu of an item follows the role. The owner can rename, move, copy, share, see the
    versions and move the item to the trash. An editor can rename, copy and upload a version. A
    viewer can open, download and copy. Each person can put a star on an item: the star is their own.
  - The toolbar is above the list. It shows the count of the selected items and acts on the
    selection: star, move and trash, or Restore and Delete forever in the trash view. "Move to trash" shows a toast with "Undo". Delete forever and "Empty trash" ask for
    a confirmation, with the first focus on Cancel.
  - The move dialog shows the folders of a drive, one level at a time. The server refuses a
    move of a folder into itself, and the dialog shows that error. See **Move to…** below.
  - The share dialog lists the owner and each grant (`drive.list_permissions`). The owner adds a
    person or an agent as a viewer, a commenter or an editor, changes a role and removes a grant. A grant from a
    folder above shows as text. "Copy link" copies the address of the item, or of the folder of a
    file. Each other person sees the list only.
    - **General access** sets who can open the item without a grant (`drive.set_general_access`): **Only people
      with access**, **Everyone in the organization** with a role and the two check boxes of `AccessControl`, or **Anyone with the link**. The last choice shows
      for a doc and a sheet only, and a dialog asks for a confirmation first. A line tells what the choice means.
    - An item can be open to the organization through its shared drive or a folder above it. The first choice is then
      **Same as its drive or folder**, because the item cannot close that access (`generalAccess.ts`).
    - A grant for an agent or a service account is for the item only (`drive.share_item`). It changes no
      scope of the account, so the dialog shows no toast for it: the list shows the grant.
  - In Shared with me, "Remove from my list" removes the own grant of the person, after a confirmation.
  - The versions dialog lists the versions of a file. Each person with access can download one. An
    owner or an editor can upload a new version and make an older version the current version.
    A new version goes in one call (`drive.upload_version`), so the dialog refuses a file over
    `DRIVE_LIMITS.fileBytes` (10 MB) before it reads the file.
  - **Download** (in the More menu, the preview and the versions dialog) clicks a temporary
    `<a download>` with the `/dl/` path of the file or of the version. The browser gets the bytes as a
    stream with the session cookie, so a large file never goes through the memory of the page.
    - A `HEAD` request to the same path comes first, because the browser shows no reason for a
      download that the server refuses. A refusal shows its reason (a toast, or a line in the dialog),
      and a 401 shows the sign-in page.
  - The menus close on Escape, and the focus goes back to the button. The arrow keys, Home and End
    move between the entries.
  - The app polls `drive.get_about` every 15 seconds while the tab is visible, and on window focus.
    When the version changes, the list loads again without a loading state. A view that can show
    items of other drives loads again on the same timer. The timer also loads the list of the
    shared drives again.
- **Shared drives** (`/drive/shared-drives`). The sidebar of Drive has a **Shared drives** entry
  below My Drive. The sidebar does not show a row for each shared drive. The page of the entry lists
  the shared drives of the person (`drive.list_shared_drives`) with the role of the person, who has
  access (**Everyone in the organization**, or the number of members) and the date. An owner or an admin also gets a link to Admin › Shared drives.
  - A shared drive has its own paths: `/drive/shared-drives/<drv_id>` for its root, and `…/trash` and
    `…/search?q=<query>` below that. A folder has the same form of path as in each other drive
    (`/drive/folders/<drv_id>/<itm_id>`). A doc and a sheet of a shared drive open in their editors.
  - In a shared drive, the Shared drives entry is the current page of the sidebar. The first entry of
    the folder path is the name of the drive (`drive.get_about` with `space_id`). A chip shows the
    role of the person: Manager, Editor, Commenter or Viewer.
  - The actions follow the role (`itemActions` in [`model.ts`](src/features/drive/model.ts)). An
    editor and a manager use **New**, change names and content, move items in the drive and put them in
    the trash. Only a manager shares an item with a person or an agent that is not a member. A
    viewer opens, downloads and copies. A commenter also comments on a doc or a sheet. `canEdit(role)`
    decides on each page if the role permits a change, and `canComment(role)` if it permits a comment.
  - A move, the trash, a restore and a copy next to the item need the member role of the person in
    the drive (`memberRole`). The role of an item can come from a direct share, and the server does
    not accept a direct share for these actions. The member roles come from
    `drive.list_shared_drives`, and from `drive.get_about` for the drive on screen. Until a role
    loads, the item has no action that needs it.
  - A person with only a direct share of an item is not a member. In Shared with me, that person
    gets "Remove from my list", and a copy goes to the root of the own drive.
  - **Members**, above the list, opens a dialog with the members and their roles. A manager, an owner
    and an admin change the name and the members there. Each other member sees the list, and can
    leave the drive with **Leave**.
  - **Trash**, above the list, opens the trash of the shared drive, for an editor and a manager. An
    editor restores an item. Only a manager deletes an item forever and empties the trash.
  - In a shared drive, the search box finds items of that drive only.
  - A copy of an item goes next to the item when the person is an editor or a manager. For a viewer,
    the copy goes to the root of the own drive.
  - The share dialog of an item of a shared drive shows one row for the members of the drive, then
    each direct share.
  - The editors of Docs and Sheets go back to the folder of the item in the shared drive for a
    member (`drive.get_about` with `space_id` gives the role only to a member). A person with only a
    direct share goes back to Shared with me, also while the role loads.
  - Known limit: `useSharedDriveAbout` gives no error to the header. When `drive.get_about` fails
    for a member, the editor also goes back to Shared with me.
- **Move to…** is in the More menu of an item and in the toolbar of a selection
  ([`ItemDialogs.tsx`](src/features/drive/ItemDialogs.tsx)).
  - The dialog starts in the drive that holds the items. **Drives** lists each drive that can get
    them (`moveTargets`): My Drive, and each shared drive where the person is an editor or a manager.
    An editor of a shared drive can move its items only in that drive, so the dialog has no Drives entry.
    While the list of the shared drives loads, the dialog says so. When the list did not load, the
    dialog shows the error with "Try again".
  - In a drive, the dialog shows the folders of one level. A move in the same drive calls
    `drive.move_items` with the `space_id` of the drive.
  - A move to a different drive first calls `drive.move_to_drive` with `dry_run: true`. A
    confirmation then tells the person who owns the items after the move, who gets or loses access,
    how many items move with the folders, and how many people keep a direct share. A refusal of the
    server shows in this dialog, with "Try again".
  - After the confirmation, the call runs without `dry_run`. A toast says "Moved …" with an **Open**
    action for the target. When the status is `moving`, the toast says "Moving …": the server
    completes the move, and the list changes at the next poll.
  - A move to a different drive is always one call, so the server moves each item or no item. The
    app does not start such a move for more than `DRIVE_LIMITS.itemsPerCall` (100) selected items:
    the dialog, and a toast for a drop, say "Select at most 100 items to move to a different drive."
  - A move in the same drive of more than 100 items makes one call for each 100 items. When a call
    fails after a different call moved items, the dialog says how many items moved, and the list
    loads again.
  - A person can also drag a row, or the selection that the row is part of, onto My Drive in the
    sidebar. During the drag, My Drive has a line around it. A drop of items from a shared drive
    opens the same confirmation. A drop of items from My Drive moves them to its root. The app does
    not start a drag when the items cannot move to My Drive. Examples: a selection with items of two
    drives, or items of a shared drive for a person who is not a manager. The drag is for a pointer
    only, and the drawer of a narrow screen has no drag: Move to… does the same.
  - At 900px and below, the sidebar is part of the drawer of the shell, and the list hides the owner
    and the size. From 901px to 1100px, the Last change column is wider, for the name of the person.
- **Document header.** The Docs and the Sheets editors share one header: a link back to Drive, the
  icon of the kind, the name (an owner or an editor changes it in place), the star, the save state,
  and a Share button for the owner. A viewer sees "View only". The header is one row with the
  height of the header row of the shell. A save state that is too long for the row gets shorter,
  and its tooltip shows all of it. At 600px and below, the save state is under the name.
- **Version history** ([`VersionHistory.tsx`](src/features/versions/VersionHistory.tsx)). An editor of a doc or a sheet has
  a button in the document header. It opens a dialog that fills the screen: the older versions by day, with the time
  and the authors, and a read-only view of the selected version (`versions.list`, then `docs.get` or `sheets.get` with
  `version_id`).
  - Docs and Sheets each give their own view ([`DocVersionView.tsx`](src/features/docs/DocVersionView.tsx),
    [`SheetVersionView.tsx`](src/features/sheets/SheetVersionView.tsx)), so a doc does not load the code of Sheets.
    A version of a sheet and a public sheet use one component
    ([`ReadOnlySheet.tsx`](src/features/sheets/ReadOnlySheet.tsx)).
  - **Restore version** has a confirmation. The version from just before the restore must have the last changes of the
    page. A doc saves them first. When a change of a doc or a sheet is not saved, the dialog says so and restores nothing. That version has the
    text **Before a restore** in the list.
  - **Name current version** keeps the content of now, after the page saved its last changes. **Name version**, **Rename
    version** and **Remove name** are for the selected version. Before the name goes away, the page asks the server with
    `dry_run`, and the confirmation tells which versions then go away. When a version has a name, the list has the
    filter **Only versions with a name**.
  - A version from just before an agent has the text **Before an agent** in the list.
  - The owner, or a manager of the shared drive, has **Delete version**, with a confirmation.
  - On a narrow screen, the list is above the version. A viewer, a saved copy and a document in the trash have no button.
    Offline mode saves no version, because a version can have deleted text.
  - An image that only a version has cannot go into the doc with a copy and a paste.
- **Docs** (`/docs/<prn_id>/<itm_id>`). The editor for one doc: the document header, a formatting
  toolbar and the text on a sheet of paper. The toolbar is a row below the header, and its buttons
  show only an icon. The paper is on the `--surface` fill. A notice (view only, a failed save or a
  conflict) is a band between the header and the toolbar. At 900px and below, and on a touch screen,
  the toolbar is one row that scrolls sideways. The path has the drive of the doc, so one link works
  for the owner and for each person with access.
  - The editor is on [ProseMirror](https://prosemirror.net). The JSON form of its schema is
    `DocContent` of the contracts: `docs.get` gives the content, and `docs.update` gets it back.
    The app writes no HTML into the page.
  - The toolbar has undo, redo, the text style (Normal text, Heading 1 to 3), bold, italic,
    underline, strikethrough, code, link, insert image, bulleted list, numbered list, quote, code
    block, horizontal rule and remove formatting. The tooltip of each button shows its shortcut.
  - Shortcuts: `Ctrl` (`⌘` on a Mac) with `B`, `I`, `U`, `E`, `K` or `\`, `Ctrl+Shift` with `X`,
    `E`, `7`, `8` or `9`, and `Ctrl+Alt` with `0` to `3` for the text style. In a list, `Tab` and
    `Shift+Tab` change the level of an item. Outside a list, `Tab` moves the focus.
  - The buttons of the toolbar are one tab stop. The arrow keys, Home and End move between them.
    A click on a button does not take the focus from the text.
  - The link dialog accepts only `http`, `https` and `mailto` links. Pasted HTML keeps only what
    the schema has. Pasted plain text keeps its lines.
  - **Pasted Markdown** gets its formats (`markdownPaste.ts`): headings, bold, italic,
    strikethrough, code, links, lists, quotes, code blocks and rules. `markdownToDoc` of the
    contracts reads the text, so a paste reads Markdown as `docs.update` does.
    - The text is Markdown when it has one format or more. Text without a format is plain text,
      and keeps each line and each empty line.
    - The paste is two steps of Undo. The first Undo gives the text back as the clipboard had it,
      for text that only looks like Markdown. The second Undo removes the paste.
    - A paste with `Shift` (`Ctrl+Shift+V`, `⌘⇧V` on a Mac) keeps the text. A paste into a code
      block keeps the text too.
    - A clipboard with HTML uses the HTML, not Markdown. A copy from VS Code is the exception: it
      has HTML with only the colors of the editor. When VS Code says that the text is Markdown
      (`vscode-editor-data`), the text is read as Markdown.
    - The lines of one paragraph join, as in Markdown. An image stays text: the id of an image
      can be the image of a different doc, and an image with a web address is not imported yet.
      HTML in the Markdown stays text.
  - **Live changes** (`live.ts`). The page opens [the socket of the doc](../dock/src/collab/README.md#the-socket-of-a-doc).
    Each change goes to the server at once, with one batch at a time and at most one batch each 250 ms. The changes of
    other people and agents show at once, also in the paragraph in which the person types.
    - Undo takes back only the changes of this person.
    - The header shows who has the doc open, without this person. On a phone, it shows only the count. The text shows the cursor and the name of
      each other editor. A person has the same color in the two places. A cursor shows after its person puts it in the text.
    - The header shows the state of the save. The browser asks before it closes a tab with changes that are not saved.
      When the page closes, it still sends the last changes.
  - **No socket.** When no socket opens for 4 seconds, the header shows **Not connected**. The page then saves with
    `docs.update` and `on_conflict: "merge"`, 1.5 seconds after the last change and when the tab hides. It reads the
    doc each 15 seconds. When a save gets no answer, the page sends the same save again, and the server does not apply it
    two times. The socket takes over when it opens again.
  - **Text that is gone.** Somebody can replace or delete the part in which this person types, for example with a restore
    of a version. When the text did not reach the server before that, no version has it. The page then shows the text in a
    notice with **Copy text** ([`RemovedText.tsx`](src/features/docs/RemovedText.tsx)).
  - **A conflict.** After a long time with no connection, the changes can be in text that somebody else changed. After a
    restore from a backup, the changes are not for the restored doc. In the two cases, the page stops, keeps the text and shows a notice. **Load the new
    version** gets the doc again. The changes that are not saved are lost.
  - When the server refuses a change, the page keeps the changes and shows the error with **Try again**. The next
    change also tries again.
  - **A change of access.** An editor who becomes a commenter or a viewer keeps the page and cannot type. When the access ends, the
    page closes the doc. When the last changes did not reach the server, the page keeps the text and tells the person to copy it.
    After a move to a different drive, the page continues at the new address.
  - **Comments.** An editor and a commenter see the threads of the doc ([`comments`](../dock/src/comments/README.md)). A viewer and a
    saved copy have none.
    - The text of each open thread has a mark. A click on it opens the thread in the panel, and a click on the quote in the panel
      scrolls to the text. The mark moves with the text: `commentPlugin.ts` has the places, and `liveComments.ts` reads the threads
      again after a `comments` frame.
    - **Comment** in the toolbar, or `Ctrl+Alt+M` (`⌥⌘M`), starts a comment about the selected text. A commenter has a toolbar with
      only this button. **New comment** in the panel with no selected text starts a comment about the full doc.
    - A commenter also selects with only the keyboard, because text that is read-only has no cursor. The up and down arrow keys select a
      block, the left and right arrow keys select a word, and `Shift` with them moves the end of the selection.
    - The panel ([`CommentsPanel.tsx`](src/features/comments/CommentsPanel.tsx)) is next to the text. At 900 px and less, it is a sheet at
      the bottom. It has a list of open threads and a list of resolved threads. `Escape` closes it.
    - `@` in a comment opens the list of people and agents of Chat. After a comment mentions somebody who cannot read it, the panel
      tells it. An owner then has **Let them comment**.
    - A comment is plain text. Only a web address becomes a link.
    - **Suggest a change** in the box of a new comment ([`NewComment.tsx`](src/features/comments/NewComment.tsx)) shows the field **New text**
      with the selected text. The comment is then the reason, and can be empty. The button is there only for a text that a suggestion can
      replace: in one block, at most 1,000 characters, and with no image (`suggestText`).
    - The doc shows an open suggestion as the old text with a line through it, and the new text after it. The new text is a decoration, so it is
      not in the doc, in a copy or in a print. The panel has **Accept** for an editor, and **Reject** for an editor and for the
      author ([`SuggestionPart.tsx`](src/features/comments/SuggestionPart.tsx)).
    - When the text of the place changes, the doc shows a normal mark, and **Accept** is off with the reason. `staleSuggestions` of
      `commentPlugin.ts` compares the text in this editor, so this is true before the server has the change.
    - A click on the text of a thread opens the panel and keeps the focus in the text. Each other way to open the panel gives it the focus.
    - An address with `?thread=<id>` opens that thread. The items of Activity use it.
  - A saved copy of offline mode has no socket and is read-only.
  - A viewer gets the text without the toolbar, and cannot change it. A link opens in a new tab.
  - The **Download** button of the header opens a menu that names each format. The button shows
    only an icon, so the menu tells the format before the browser saves a file.
    **Download as Markdown (.md)** saves the `markdown` of `docs.get` as `<name>.md`, after the save
    of the last changes. The Blob has the type `text/markdown`. The file names each image by its
    id, and has no image files.
  - **Images.** A doc holds its own images ([`docs`](../dock/src/docs/README.md#images)).
    - **Add.** A person drops image files on the page, pastes a picture, or uses **Insert image**:
      **Upload from this computer**, **From Drive** (a dialog with the folders and the image files
      of My Drive and of each shared drive) or **From a web address**. The file is a PNG, JPEG, GIF
      or WebP image of at most 10 MB. The page tells the reason for a file that it refuses.
    - A new image shows at once from its own bytes, with "Uploading…". It is not in the document
      yet: the editor draws it as a decoration at its position, and the text can change around it.
      When the upload ends, the image goes into the document, and one Undo removes it. When the
      upload fails, the image goes away and a message shows the reason. Backspace directly after
      the image cancels it. An image also goes away when a person deletes the text around it.
    - **Exact values.** The document has only values that a save keeps, so the server and the editor
      have the same positions. `exactTransaction` corrects each change before it applies: a paste
      can bring a link that is not safe, a wrong heading level, or an image of a different doc.
    - A line shows where a dragged image or file goes. A drag moves an image in the text.
    - **Pasted HTML.** A picture with a `data:` address is uploaded. A picture with an https
      address goes to `docs.import_image`: the server downloads it one time. The page never loads a
      pasted address. A copy of one picture has its bytes and, often, HTML with its address: the
      bytes win. A paste with text and pictures keeps the text.
    - **A copy between docs.** The clipboard has the id of the image and its doc, and no address.
      A paste into a different doc copies the image with `docs.copy_image`. The image keeps its
      options. A paste of an image that this tab does not know yet, for example from a second tab
      of the same doc, asks the server for the image in the same way. An image that still uploads
      does not go to the clipboard.
    - While an image uploads, the page does not load new content from the server, because that
      content has no place for the image. The header shows "Not saved yet", also after the save of
      the text ends, and the browser asks before it closes the tab.
    - **A selected image.** A click selects an image. The image toolbar then takes the place of the
      formatting toolbar, so the page does not move. It has **In line**, **Wrap text** and **Break
      text**, the side (left, center, right), the size (25% to 100% of the text width, or the
      original size), **Crop**, **Alt text**, **Caption** and **Remove image**. Each change is one
      step of Undo.
    - **Size.** The four corners of a selected image change its width. The image keeps its shape,
      and shows its size in pixels while a corner moves.
    - **Crop.** The dialog shows the whole image with a frame. A person drags the frame or its 8
      handles. With the keyboard, the frame and each handle are buttons: the arrow keys move them
      by 1% of the image, or by 10% with Shift. The doc keeps the whole file. After a crop, the
      picture keeps its scale.
    - **Caption.** The caption is a line below the picture. The person types in it. Enter and
      Escape go back to the text. A caption line without text goes away.
    - **Layout.** An image in the line is a character of the text. With **Wrap text**, the image
      floats at the left or the right. With **Break text**, the image is on its own line. At 600px
      and below, an image at one side is on its own line.
    - The picture of an image comes from `docs.get_image` as base64, and shows from a `blob:`
      address of a raster type. An image gets its bytes when it is near the screen, and at most 4
      requests run at one time.
    - A viewer sees the images and the captions, and cannot change them.
  - The editor does not make blocks deeper than `DOC_LIMITS.depth` minus 2, because the server
    refuses a doc that is too deep.
  - The editor is a separate chunk. A person who uses only Mail does not load it.
- **Sheets** (`/sheets/<prn_id>/<itm_id>`). The editor of one sheet: the document header, a toolbar,
  a formula bar, a grid with the columns A to AZ and the rows 1 to 1000, and the tab bar under the grid.
  - The server calculates each formula. The page sends the inputs that change
    (`sheets.update_cells`) and shows the results that come back. The page never calculates.
  - The grid shows A to Z and 50 rows at least. It grows to 5 columns and 20 rows after the last
    cell that has an input, and it always holds the selection. It draws only the rows near the
    rows on screen. The column letters and the row numbers stay in view.
  - A number is on the right, with at most 10 significant digits. Text is on the left. TRUE and
    FALSE are in the center. An error such as `#DIV/0!` has the danger color, and its tooltip
    shows the input.
  - The selection has no color: the selected cells have the `--selected` fill, and the active cell
    has a 2px ring in `--focus`. The letters and the numbers of the selection have the `--hover` fill.
  - A click selects a cell. Shift-click and a drag select a range. A click on a column letter, a
    row number or the corner selects the column, the row or all cells. On a touch screen, a tap
    selects, so a scroll does not move the selection.
  - Keyboard: the arrow keys move, and Shift with an arrow key grows the range. Tab and Shift+Tab
    move right and left. Home goes to column A, and `Ctrl+Home` (`⌘` on a Mac) to A1. Page Up and
    Page Down move one page. `Ctrl+A` selects all cells.
  - A typed character starts an edit that replaces the input. F2, Enter or a double click start an
    edit that keeps the input. Enter saves and moves down, Shift+Enter moves up, Tab moves right,
    and Escape cancels. In an edit that a typed character started, an arrow key also saves and
    moves. Delete and Backspace clear the selected cells.
  - The formula bar shows the input of the active cell, and an edit there does the same save. The
    name box shows the active cell. Type a cell such as `F6` in it and press Enter to go there.
  - Copy puts the inputs of the range on the clipboard as tab-separated text, so a paste keeps
    each formula. Cut also clears the range. Paste writes a block from the first cell of the range
    and stops at the last row and column. One pasted value fills a range of more than one cell.
  - `Ctrl+Z` undoes the last change of this page, and `Ctrl+Y` or `Ctrl+Shift+Z` does it again.
  - The toolbar is a row below the header, with the rules of the Docs toolbar: one tab stop, quiet
    icon buttons, and one row that scrolls sideways on a touch screen. A viewer gets no toolbar.
    While the cells of the tab did not arrive, its buttons do nothing.
  - The groups of the toolbar: Undo and Redo; currency (`$`), percent (`%`), fewer and more decimals;
    bold and italic; text color and fill color; align left, center and right; Clear formatting; and
    the Σ menu. `$`, `%`, `.0`, `.00` and `Σ` are text, because Iconoir has no icon for them.
  - Undo and Redo do the same as their shortcuts. A click on a toolbar button ends an open edit and
    keeps its input first.
  - A format button shows the format of the active cell (`aria-pressed`), and a click changes each
    selected cell with `sheets.format_cells`. A toggle that is on removes its field. The decimal
    buttons start from the digits that the active cell shows. `Ctrl+B`, `Ctrl+I` and `Ctrl+\`
    (`⌘` on a Mac) in the grid do bold, italic and Clear formatting.
  - The color menus have nine colors and Automatic, or No fill. The text colors are easy to read on
    the light and the dark background. The fills are light. Text on a fill without its own color is
    near black, or white on a dark fill, also in the dark appearance.
  - A format shows at once. The store sends it after the inputs that wait, with the same queue, so a
    failed format change gets the same notice and **Try again**. The page uses the rules of the
    contracts (`patchFormat`, `formatCellNumber`), so a number shows the text of its format, for
    example `$1,234.50`, before the answer arrives.
  - A format change is one Undo step. Undo sends the exact formats of before for each cell of the
    range. A change that changes nothing, such as Bold on a bold cell, makes no step.
  - Copy, cut and paste move inputs only. A pasted cell keeps the format that it has.
  - A selected cell with a fill keeps the fill under a tint of the selection. An error and an input
    that waits for its result keep their own color over a text color.
  - The Σ menu has `SUM`, `AVERAGE`, `COUNT`, `MAX` and `MIN`. `Alt+=` (`⌥=` on a Mac) in the grid
    does `SUM`. The page writes only the formula. The server calculates it.
  - With one empty cell selected, an edit of that cell starts with the function of the numbers directly
    above the cell, for example `=SUM(B2:B8)`. When the cell above has no number, the function reads
    the numbers to the left. The edit selects the range, so a typed range replaces it. Enter saves.
  - With a range selected, the formulas go after the range in one change, so one Undo removes them.
    A range with more than one row gets one formula below each column. A range of one row gets one
    formula to the right. The selection then moves to the new cells.
  - A formula never replaces an input. When the selected cell, or a cell for a result of a range,
    is not empty, or is outside the sheet, a message tells why, and nothing changes.
  - **Comments.** An editor and a commenter see the threads of the sheet, in the same panel as in
    [a doc](../dock/src/collab/README.md#the-cell-of-a-thread). `useSheetComments.ts` has their state, and `sheetComments.ts` has the pure rules. A
    viewer and a saved copy have none.
    - A cell with an open thread has a mark in its corner, and a text for a screen reader.
    - The comment button at the end of the formula bar, or `Ctrl+Alt+M` (`⌥⌘M`), starts a comment about the active cell. When
      the cell has an open thread, it shows that thread. A commenter has the button too.
    - In the box of a new comment, **Full sheet** makes the comment about the full sheet.
    - The panel has the order of the tabs and the rows. A click on the name of a cell shows its tab and selects the cell. A
      selected cell with a thread makes that thread the active one.
    - When somebody deletes the tab, the panel keeps the thread and tells it.
    - After the panel closes, the focus goes back to the control or the grid that opened it.
    - The page reads the threads again after a `comments` frame and after each new connection. With no socket, it reads them
      each 15 seconds.
    - An address with `?thread=<id>` opens that thread and its cell. The items of Activity use it.
  - The grid is one tab stop (`role="grid"` with `aria-activedescendant`). Escape and then Tab
    leave the grid.
  - The tab bar shows each tab of the sheet. A click shows a tab. The tabs are a `tablist`: the
    arrow keys, Home and End move the focus, and Enter shows the tab. In the grid, `Alt+↓` and
    `Alt+↑` (`⌥` on a Mac), or `Ctrl+Shift+Page Down` and `Ctrl+Shift+Page Up`, show the next tab or
    the tab before, and the grid of that tab gets the focus.
  - An editor gets **+** (add a tab) and **⋮** (the menu of the active tab: Rename, Duplicate, Move
    left, Move right, Delete). A double click on a tab also starts a rename. Delete asks first. The
    server refuses a name that a different tab has, and the page shows its message.
  - The rename field covers its tab and is outside the tablist, so the tablist holds only tabs.
    Enter keeps the name and Escape cancels: the focus then goes back to the tab. A blur also keeps
    the name. The Enter that ends an input method composition does not end the rename.
  - Each tab has its own editor, so the selection, Undo and Redo, and the scroll position belong to
    the tab. The page keeps them while a different tab is open. A rename clears Undo and Redo of
    each tab, because the steps hold formulas with the old name. This is also true for a rename by a
    different person, and for a rename whose next read fails: the page clears them when a tab
    name in the snapshot changes.
  - While the cells of a tab did not arrive, the grid takes no edit, and the store refuses a change
    to that tab. An edit then would start from an empty input and delete the real input.
  - A rename changes the formulas of each tab that refers to the old name. The cells that the page
    read before the rename still show the old name, so the grid shows them without edits until a
    new read of that tab.
  - The store keeps the cells of each tab that the page read. A new tab shows these cells at once,
    and the store gets the tab again.
  - The changes of all tabs go through one save queue. A change of the tabs waits for the cells in
    the queue, and then the store gets the active tab again, because a rename or a delete can change
    its formulas. When somebody deletes the open tab, the page shows the first tab and a
    message with the name of the deleted tab.
  - When the cells in the queue do not save, a change of the tabs stops with a message, so a copy
    cannot miss them. Only a delete of the tab that has them continues.
  - A changed input shows at once, in a muted color until the server answers. The page sends one
    request at a time. Changes that arrive during a request go into the next
    request. A change of more than 5,000 cells goes in parts. An input of more than 2,000
    characters is refused with a message.
  - A change of cells or formats names no `base_revision`. Thus the changes of others to different cells stay, and
    the last write of one cell wins. `conflict` then means only that too many others write the sheet now: the page
    sends the change again, 3 times, after a random wait. When a save fails, a notice shows the error with **Try again** and **Discard my changes**, and the
    changes stay on screen. The browser asks before it closes a tab with a change that is not
    saved.
  - A viewer gets a read-only grid: selection and copy work, and the formula bar shows "View only".
  - **Live changes** (`live.ts`). The page opens [the socket of the sheet](../dock/src/collab/README.md#the-socket-of-a-sheet).
    The socket tells each new revision. The page then reads its active tab, at most one time each second. The changes of
    this page that wait stay on top.
    - The answer of a write has only the cells of that write. When somebody else changed the sheet directly before it, the
      page keeps the answer and also reads the tab. A write that changed nothing completes no cells.
    - The text that a person types in a cell stays while somebody else changes that cell. A person who opens a cell and
      types nothing keeps the change of the other person.
    - The header shows who has the sheet open, as for a doc. The grid shows the selected cell of each other editor in
      the color of that person, and the name for 3 seconds after each move. The list in the header has each name for a screen reader.
    - When no socket opens for 4 seconds, the header shows **Not connected**. The page then reads the sheet each 15 seconds.
    - A change of access and a move to a different drive work as for a doc. A saved copy of offline mode has no socket.
  - The page also gets the sheet again on window focus, for example for a new name.
- **Calendar** (`/calendar`, `/calendar/week/<date>`, `/calendar/month/<date>`). The own calendar of
  the person, in the time zone of the browser. The rail has **Calendar** after Chat. The calendar of a
  person who lets the person schedule is at `/calendar/person/<id>/<view>/<date>`: the **Calendar** list
  of the toolbar opens it. **Calendar › Settings › Sharing** gives and removes access to the own calendar.
  - The header row has **New event** and, at its right, the gear of the calendar settings. The gear
    opens a menu. Now the menu has only **Sharing**. A settings view comes later.
  - The toolbar has **Today**, **Previous** and **Next**, the title of the period, and the **Week** and
    **Month** views. Each period has its own path, so a reload or a link opens the same week or month.
    A week starts on Sunday.
  - The week view has a row of all-day events and a grid of hours that opens at 7 AM. Events that
    overlap go side by side. An event that goes past midnight shows on each of its days. A line shows
    the time now in the column of today. A click on a free hour opens a new event at that hour.
  - **A drag across free time** in a day of the week view shows the time of the drag, in steps of 15
    minutes. The release opens the dialog of a new event with that start and that end. Escape stops the
    drag. The page then calls `calendar.create_event`, as for each new event.
  - **A drag of the lower edge** of a timed event in the week view changes its end, in steps of 15
    minutes, to midnight at most. The event shows its start and its new end during the drag.
    - The release calls `calendar.update_event` with `when` and `base_revision`. The start keeps its
      instant. The page shows the new end before the answer, and then the event of the answer.
    - On the day that the clock goes back, a time of the repeated hour has two instants. The new end is
      the instant after the start that is nearest to the end before (`resizedWhen`).
    - For one occurrence of a series, the page first asks "This event" or "All events", as the dialog
      does. "This event" calls `calendar.update_occurrence`. **Cancel** puts the event back. For "All
      events", the series keeps the instant of its start and gets the new length (`withLengthOf`).
    - On an error, a toast tells the reason and the event goes back. On `conflict`, the calendar loads
      the new version.
    - The load after the answer is a load of the period on the page. The person can go to a different
      week before the answer comes.
    - An invitation, an all-day event and an event that shows only in part do not have this edge. An
      event that goes past midnight has the edge on its last day.
    - The change sets the response of each attendee to `needs_action`, as each change of the time does.
  - A touch scrolls the grid, so a drag needs a mouse or a pen ([`gridDrag.ts`](src/features/calendar/gridDrag.ts)).
  - The month view has six weeks. A day shows at most three events, and **N more** opens the week of
    that day. The number of a day opens its week. A click on free space opens a new event on that day.
  - At 600px and below, both views become a list of the days of the period that have events, and the
    dialog fills the screen.
  - **New event** and a click on an event open the event dialog: the title, **All day**, the start
    and the end, the location and the description. An all-day event shows its last day, and the page
    sends the day after it (`end_date`). The dialog checks the time with `checkWhen` from the
    contracts, so it shows the text of the server. A new event has one idempotency key for the
    dialog, so a second click on **Save** adds one event. A change sends `base_revision`, and sends
    `when` only when the time changed. On `conflict`, the dialog says that the event changed in a
    different place. **Delete** asks first, and **Cancel** goes back to the form.
  - **Repeats** offers each day, each week, each 2 weeks and each month, and **Ends** offers never, a
    date or a number of times. The dialog checks the rule with `checkRecurrence` from the contracts. A
    rule that the dialog does not offer shows as text. **Reminder** offers none, 5, 10 and 30 minutes
    before, for a timed event. It calls `calendar.set_reminder`, which does not change the revision.
    **Attendees** adds people of the organization.
  - **An occurrence of a series.** A save or a delete first asks "This event" or "All events". "This
    event" calls `calendar.update_occurrence` or `calendar.cancel_occurrence`. "All events" reads the
    series with `calendar.get_event`, and calls `calendar.update_event` or `calendar.delete_event`. A move
    of the occurrence moves the first occurrence by the same days and to the same wall clock time
    (`seriesWhen`). A change of the rule or of the attendees is for all events, with no question.
  - **An invitation.** The dialog of a copy of an attendee shows the organizer and the rule, with
    **Accept**, **Decline** (`calendar.respond_to_event`, with the same question for an occurrence) and the
    reminder. The fields do not change. When a delegate sent the invitation (`sent_by`), a line tells
    "Sent by <name>, an agent, for <organizer>" (no "an agent" for a person). **Remove from my calendar** asks
    first, then calls `calendar.delete_event`: the organizer sees that the person declined, and a later
    change of the event does not add it again. **Calendar › Settings › Sharing** tells the limit of an agent from `calendar.get_org_settings`. While it loads, or
    after an error, the text tells only that an owner or an admin sets the limit.
  - **Invitations by mail.** **Invite by mail** under the attendees takes an address outside the
    organization. Enter or the button adds it as a chip "<address> (by mail)", with the answer. The address
    of a person of the organization adds that person. A repeated event cannot have such an address, and the
    field tells that. The save sends `attendee_emails`. The delete question tells that each address gets a
    cancellation by mail.
  - **A meeting by mail.** Its dialog shows the organizer with the address and a note that the meeting came
    by mail from outside the organization. Each text shows as text only. **Accept** and **Decline** send the
    answer by mail. **Remove from my calendar** asks first, then calls `calendar.delete_event`: the
    organizer gets no mail.
  - **The Meet link.** The form has a **Meet** row. **Create Meet link** shows "A Meet link is added when
    you save." with **Undo**, and the save sends `meet: "create"`. An event with a link shows **Join
    meeting** (a new tab), **Copy link** and **Remove link**. **Remove link** shows that the call stops at the
    save, with **Undo**, and the save sends `meet: "remove"`. The focus moves to the first control of the new
    row. A repeated event says that the link is for each event of the series. A change of the link does not
    decide the scope of the other fields: from one occurrence, a change of the title or of the time still asks
    **This event** or **All events**. For **This event**, `calendar.update_event` sends only `meet` first, so a
    refused link changes nothing, then `calendar.update_occurrence` sends the fields. When only the second
    request fails, a retry sends only the fields, on the revision after the link. The row then says that the link
    change is saved, with no **Undo**. The dialog of an invitation shows **Join meeting**. A redacted
    event shows no link. The delete question tells that the link stops, also for **All events** of a series.
  - An occurrence of a series has the repeat mark before its title. A declined event has its title
    struck through. The key of an entry is its occurrence id.
  - **Reminders.** Each page of the app shows a toast for the `calendar.reminder` event of the events
    socket (`useCalendarReminders`), with **Open**. The filter **Calendar** of
    [Activity](#activity) shows the reminders. A click on such an item opens the week of the event.
  - The page gets the events of the period with `calendar.list_events` and each page of it. It keeps
    them current from the change feed (`sync.ts`): for each period, it gets the cursor of now with
    `calendar.list_changes` first, then the events. On `calendar.changed` of the events socket, on
    `hello` after each connect, and on window focus, it reads the changes after its cursor. A change, or
    an expired cursor, loads the period again. While the socket is down, it reads the changes every 30
    seconds when the tab is visible. The cursor moves only after the period loaded (`createSync`): after
    a failed load, the next read of the feed gives the same changes, and the period loads again. A failed
    load after the first one keeps the events on screen. It also loads the period after each change of
    the person. A failed first load shows the error with **Try again**. A screen reader hears "Loading events…" and "No
    events this week".
  - Each day is a region with the full date as its name, and today has `aria-current="date"`. The name
    of an event has its title, its time and its location. The hour and day slots are hidden from
    assistive technology and from the Tab key: **New event** does the same for a keyboard. The lower
    edge of an event is hidden in the same way: the end fields of the dialog do the same.
- **Meet** (`/meet`, [`MeetHome.tsx`](src/features/meet/MeetHome.tsx)). **New meeting** calls
  `meet.create_meeting` and shows the link with **Copy** and **Join now**. **Join a meeting** opens a link or a code.
  When Meet is not set up, an owner or an admin sees a notice with a link to Admin › Meet (`meet.get_settings`). A
  member sees the reason of the server after **Create meeting link**.
- **A meeting link** (`/meet/<code>`, [`MeetRoomPage.tsx`](src/features/meet/MeetRoomPage.tsx)). The page needs
  no session: a guest from outside the organization types a name, and a member joins as itself. The page shows
  the preview of the camera and the microphone, then the lobby, then the call (`CallView.tsx`): mute, camera,
  leave, and for the host the lobby with **Admit** and **Deny**, **Remove** and **End call for everyone**. The media
  goes through the Realtime SFU with the routes of the meeting (`callApi.ts`, `mediaSession.ts`,
  `signaling.ts`). A refused camera joins with audio, and a browser with no devices can ask to listen. An end, a
  cancel or a removal shows its own page.
  - **Microphone and camera** (`DeviceSettings.tsx`, `devicePrefs.ts`). The device check has a list of the
    microphones and a list of the cameras. The call has **Settings** with the same lists. A selection opens the
    device at once: the preview changes, or the call sends the new device on the same connection. The browser keeps
    the choice for each person (`asterra.meet.devices.` in the [Data inventory](#data-inventory)), and the next call
    opens the same devices. When the saved device is not connected, the page opens the default device. A device
    that the browser gives a new id is found by its name. While the camera is off, a selection only changes the
    choice. A device that does not open shows the reason. The lists change when a device connects or disconnects.
  - **Screen share.** **Present now** asks the browser for a screen, a window or a tab (`openScreen` of
    `devices.ts`) and sends it as a third track (`startScreen` of `mediaSession.ts`). The button shows only in a
    browser that can capture a screen. The shared screen of a different participant shows in a large area with
    its whole picture, and the tiles are a strip next to it, or below it on a narrow page. The presenter sees a
    note with **Stop presenting**, not its own screen. The control of the browser stops the screen share too. A
    meeting has one screen share: while a different participant presents, **Present now** asks first, then
    presents in its place. That participant gets a notice, and its capture stops (`screenLost`).
  - **In-call messages** (`CallChat.tsx`). A member of the organization has a chat button in the call. It opens a
    panel beside the participants with the messages of the chat room of the meeting (`chat.open_meeting_room`): the
    list, older messages, reactions, edit, delete, a copy of the link of a message, and a box for a new message.
    There are no threads and no new files in the panel. **Open in Chat** opens the same room in a new tab. A dot on
    the button shows new messages while the panel is closed. The person reads the new messages only while the list
    is at its end. The panel reads the changes of the room each 15 seconds too, because a proxy can block the room
    socket. When the call state names the room, the panel mounts hidden and joins the room, so it can count new
    messages. The panel is a separate chunk, so a guest never loads the chat editor.
    The page of a meeting has no session context, so the panel reads `account.whoami` and sets the signed-in
    person: the chat outbox sends only for that person. A link of a message opens in a new tab, so the person
    stays in the call. When the chunk does not load, the panel shows a note, and the call continues. The close
    button of the panel puts the focus on the chat button.
  - **In-call messages of a guest** (`GuestChat.tsx`). An admitted guest has the same chat button when the call
    state has `guest_chat`. The panel is plain text: a list (`role="log"`) and a text box, with no chat editor and
    no chat chunk. It shows only the messages from the admission of the guest on. It reads the changes at the
    mount, at each `chat` frame of the socket of the call, at each new socket, and each 30 seconds. A send has an
    idempotency key, and a second try of the same text uses the same key. When `guest_chat.can_send` is false, the
    box goes away and a note tells the guest that the host turned off messages. The state has no `guest_chat` while
    no member of the organization is in the call: the button and the panel go away, and they come back, with the
    messages from the admission on, when a member joins again. A message of a guest shows the
    badge **guest** in the chat panel of a member, in Chat and in search.
  - **Who can send** (host only). The host has the check box **Let everyone send messages** in the controls. It
    calls `meet.update_meeting` with `chat_send`. The call of a chat room has no check box. A member that cannot
    send sees the note of a room that it cannot post in. The panel of a member reads the rule from `chat.can_send`
    of the call state too. That state comes on the socket of the call before `can_post` of the room changes, so
    the box goes away at once.
- **Chat** (`/chat`, `/chat/<room_id>`, `/chat/<room_id>/<seq>`, `/chat/<room_id>/<seq>/<reply seq>`,
  `/chat/threads`, `/chat/search`). A sidebar with the rooms and the direct messages of the person,
  and one room with its messages and a box for a new message, or one view. A profile is not part of
  Chat: it has its own page (see **Profile**).
  - Profiles, room members, and direct messages show presence. The page reads only the names visible on screen.
    Each read includes up to 50 principals. The page refreshes them every 10 seconds.
    An agent opens no events socket, so its availability is always offline. The page shows no availability
    for an agent. A profile and the member list show only its custom status. The sidebar and the header show nothing.
  - The room composer sends one typing event every three seconds at most. The name clears after six seconds without another event.
    The room socket sends no typing events to hidden tabs or thread feeds.
  - **A call in a room.** The header of a room has a call button for a member that can post. The composer has the
    built-in command `/meet`. The server reserves that name, so no slash command of the organization has it. Both call
    `chat.start_call`. The page opens a new tab at the click, then sends the tab to the call when the answer comes:
    a browser blocks a tab that opens later. The room shows the message of the call with **Join**, which opens
    the call in a new tab. The message of a call has no **Change** button.
  - **The home page** (`/chat`, `ChatHome.tsx`, `home.ts`). The Chat button of the rail opens it. It is the page
    without an open room. It shows what waits for the person. Each row opens its room, its direct message or
    its thread. The page opens no room by itself.
    - **The top.** A greeting with the first name of the person, for the hour of the device. One line tells
      the number of conversations with new messages and of threads with new replies, or "You are up to date."
      The buttons are **Jump to…** (the quick switcher), **New room**, **New direct message** and
      **Find an open room**.
    - **Threads.** The threads that the person follows, at most 4: the threads with new replies first, then
      the newest reply first (`chat.list_threads`, the first 30). Each change of `threadsTick` reads the list
      again. A card shows these parts:
      - The room, the time of the newest reply, and the number of new replies.
      - The author and the start of the first message.
      - The initials of the people who replied last, the author and the start of the newest reply, and the
        number of replies.

      The first message and the newest replies come from `chat.list_replies` (`newest`, `limit: 3`), again
      after a new reply or a new `version` of the room.
    - **A card opens its thread.** The card is a link to a reply, `/chat/<room_id>/<seq>/<reply seq>`. So
      the room opens the thread at once, Back returns to the home page, and a new tab opens the thread too.
      The reply is the oldest loaded reply after the read marker of the person, or else the newest reply.
      Until the read of the card ends, a click opens the room with the thread of the first message, as a
      draft of a reply does. **All threads** opens the Threads view. A person who follows no thread sees one
      line that tells which threads show there.
    - **Unread** and **Recent.** The rooms and the direct messages of the room list of the sidebar, without
      archived rooms: at most 8 rows together. Unread shows a room with a mention first, then a direct
      message, then each other room, the newest message first. **Show more** shows each unread room. Recent
      shows the rooms that the person read, the newest message first. A row shows the name, the presence of
      the other member of a direct message, the time of the newest message, its author and its start, and
      the badge of the sidebar. The newest message comes from `chat.list_messages` with `limit: 1`, one read
      for each row that shows, and again when the `version` of the room changes. So the room list stays
      one read without a call to each room. With no unread room, Unread shows "No unread messages."
    - **Mentions and reactions.** The 4 newest items of the Chat filter of [Notifications](#notifications)
      of the kinds `mention`, `reaction`, `reminder` and `card_action`. The page reads 4 items of each kind
      (`notifications.list` with `kind`), in parallel, and merges them in the order of the feed. So a long run
      of replies or decisions does not hide an item. The server removes the items of a deleted message from a
      page, so a short page with a cursor reads on (`newestOfKind` in `home.ts`). Such a read asks for a full
      page of 100 items, so a feed of many deleted messages costs few reads. A reply in a followed thread shows as a thread, and an item of a decision has its
      buttons on the Notifications page. A click marks the item as read (`notifications.mark_read`) and
      opens the message. Each `notifications.changed` event reads the items again. **All activity** opens the
      filter. The part does not show without an item.
    - **Drafts.** The 3 newest drafts of the server (`chat.list_drafts`) in a room of the person, and one line
      with the number of scheduled messages and the room and the time of the next one
      (`chat.list_scheduled_messages`). A draft opens its room or its thread with its text in the box, as in
      the Drafts view. The part does not show without a draft and without a scheduled message.
    - **A person in no room.** The page shows "Welcome to Chat" with the first name, one line about rooms and
      direct messages, and three cards: **Find an open room**, **New direct message** and **New room**. The
      full card is the target of its button, and the text of the card is the description of the button.
      **Jump to…** is below the cards.
    - **Loading and errors.** While the room list loads, the page shows gray placeholders with the size of the
      content, and tells a screen reader "Loading your conversations…". A room list that did not load shows
      the reason and **Try again**. Threads that did not load show the reason and **Try again** in their
      part. A newest message that did not load leaves its line empty. The parts for mentions and for
      drafts do not show when their read fails: the sidebar has the links to their views.
    - **Layout.** The page is one column: Threads, Unread, Recent, Mentions and reactions, Drafts. When the
      page is 760px wide or more (a container query, so the sidebar does not count), it has two columns:
      Threads, Mentions and reactions and Drafts at the left, and Unread and Recent at the right, 330px wide.
      At 759px and below, **Jump to…** has its own row. No part scrolls sideways at 320px. The times use
      `whenLabel`: the time for today, "Yesterday", the day of the week for the 5 days before, or the date.
    - `home.ts` has the pure rules: the greeting, the order and the limits of the lists, the texts of the
      counts, the time buckets, the reply that a card opens at, and the kinds of the feed that show.
      `test/chatHome.test.ts` tests them. `e2e/tests/chatHome.spec.ts` tests the page.
  - **Search** (`/chat/search?q=<query>&room=<room_id>`, `SearchView.tsx`, `searchModel.ts`).
    - "Search" at the top of the sidebar opens the view. The path has the query, so a search has a link,
      and the back button of the browser goes to the search before. With `room`, the search is in that
      room only, and a link goes to the search in all rooms.
    - The header of a room has a search box for a member. A submit opens the view for that room. Below
      1100px, the box is a button that opens the view.
    - Ctrl+F and ⌘F open the view from each page of Chat (`useSearchKeys`): from a room that the person
      is a member of, for that room. The room view handles the keys while a room shows, because it knows
      the role of the person also for a room that is not in the sidebar list. In the view, the
      keys move the focus to the box. A search of the browser finds only the messages that show, so Chat
      takes these keys. While a dialog is open, the keys stay with the browser. The hook adds its listener in a
      layout effect, so the listener is there before the browser shows the page.
    - The results come from `chat.search_messages`, 20 for each page, with **Show more**. A page of the
      server can have no result and a next page: the view then asks for the next page, at most 5 times.
      The menu **Best match** or **Newest** sets `sort`, and shows the order that the server used. For a
      query with filters only that is the time: a note then tells that such a search has no best match.
    - Each result has the room (for a search in all rooms), the author, the time and the text. The words
      that the server found (`highlights`) are in `<mark>` elements (`resultParts`). A long text shows
      280 characters around its first found word. A click opens the message in its room, or the reply
      in its thread (`parent_seq`).
    - A query that the server refuses shows the message of the server, which tells what to write.
    - A submit of the query that shows reads again, for example after a failure.
    - **Recent searches.** The browser keeps the last 8 queries of the person in `localStorage`
      (`soldock:chat-searches:<principal id>`), the newest first. The view shows them while the box has
      no search, and **Clear** removes them. A sign-out, and a sign-in of a different person, remove
      them (`forgetOtherSearches` in `App.tsx`). They do not go to the server. An answer that comes after
      the view went away, or after a sign-out, writes nothing. A search in one room shows no recent search
      with an `in:` filter.
  - The sidebar has **New room**, the rooms (a lock for a private room), and the direct messages
    with the name of the other member. A room with a message that the person did not read shows in
    bold with the number of unread messages at the right ("99+" above 99). A screen reader reads
    "2 unread messages". A room with a message that mentions the person has a red badge with `@` and
    the number of mentions in place of that number (`mention_count`). A screen reader reads
    "1 mention of you, 3 unread messages". A direct message row shows a round avatar with the initials of
    the other member, and an "agent" mark for an agent. The magnifier opens the list of the public
    rooms, where the person joins a room. The plus opens a list of people and agents for a new
    direct message.
  - A room or a direct message with a star of the person is in the **Starred** part at the top of
    the sidebar, and not in its other part. The Starred part shows only when the person has a
    star. Each list of the sidebar has the name of its heading for a screen reader.
  - The sidebar does not show an archived room (`archived_at` is set), also when it has a star or is in a
    custom section. The room stays in the room list, so **Jump to…** and Search still find it, and its
    page still opens. When an owner archives the room, the `chat.room` event removes it from the sidebar.
  - The open room has a WebSocket to its room (`/ws/chat/rooms/<room_id>`), for a member. The
    socket brings each new, changed and deleted message, and the page shows it at once. The page
    sends nothing on the socket but pings: each change is an operation.
  - Each message event has the version of the room. When a version is missing, the page calls
    `chat.list_messages` with `changed_after`. The first event of a socket has the version of the
    room, so the page gets what changed while it had no socket.
  - A restore from a backup closes the socket with code 1012 (`CHAT_SOCKET_CLOSE.restored`). The
    changes after a version do not show the messages that the restore removed or changed. So the
    page loads the whole room again, and opens a new socket at once. An open thread, also in the
    Threads view, gets a `reset` and loads its newest page again. The view drops the answer of
    each read that started before that load, and the follow state of such a read too. A follow or
    marker call that started before the load changes nothing when it fails. If it has a response,
    the view drops the follow state of the load and reads the follow state again after the call.
  - The socket also brings each reply of a thread. The sync keeps its version, and the room list
    leaves it out (`inRoomList`), unless its author also sent it to the room. A reply changes its
    parent first, so the list gets the new summary of the thread in the same order.
  - **Threads.** A message with replies shows the summary of its thread under it: the initials of
    the newest authors, the number of replies and the time of the last reply. The button opens the
    view of the thread. The bar of actions of each message has "Reply in a thread" too, with the chat
    icon of the Threads view. A reply that also went to the room shows the summary of the thread of
    its parent. The summary opens that thread. When the list does not have the parent, the button
    shows "View thread".
    - The view of a thread (`ThreadPanel`) is a column at the right of the room. On a wide screen
      (900px and more) the room gives it 400px, so no control of the room is under it. On a narrow
      screen it takes the width, and the room under it is hidden, so the Tab key goes to no control
      that nobody sees. It has the message that starts the thread, its replies oldest first, and a box
      for a reply. "Also send to <room>" sends the reply to the room list too.
    - `createThreadView` (`thread.ts`) keeps the data of the view, with no DOM. The watch of the socket
      (`watchMessages`) starts before the load. A change that comes during the load waits, and goes
      into the thread after it. The load reads the newest page of `chat.list_replies` (`newest`) in one
      request, then the changes after the version of that page.
      - "Show older replies", and a scroll to the top of the view, read the page before the first reply
        that shows (`before`). One read runs at a time. The reply that showed stays at its place. A
        failure shows its reason, and the button tries again.
      - While older replies do not show, a change of a reply before the first reply that shows does not
        go in, so the list has no gap. While a read of an older page runs, the view keeps each message
        that it takes, and puts them in again after the page. So an old copy of the page never
        replaces a newer copy.
      - With older replies that do not show, the count of the view is the count of the thread.
      - The read marker never moves past a new reply that did not load. When the newest page does not
        reach the marker and the thread has new replies, the view reads older pages until it does, at
        most 4 pages (`UNREAD_PAGES`). After that, a scroll reads them. The "New" line is after the
        marker of the first state, and it shows when the view has the replies after that marker.
      After a new connect of the socket, the view reads the changes after its version, in pages. A new
      room list gives the version of the open room. The view reads only when that version is after
      its own version and after each version that it asked for before, or when its last read failed
      and the wait before a retry is over. The wait is 1 s, and it doubles after each failure, up to
      60 s, so the room lists of other rooms do not repeat a read that fails.
      A room list during a read for the same version adds no read. A room that is not in the room list
      has no version, so its thread reads at most one time in 15 s (`THREAD_POLL_MS`). Thus a change in a different room makes
      no read, and the view stays current without a socket too. A failed read keeps the version, so
      the next read asks for the same changes.
    - A send has an idempotency key for the exact reply and options that it sends (`replyAttempt`).
      A reply that fails stays in the box, with the reason. A second Enter with the same reply keeps
      the key, so it posts one time. A changed reply, or a changed "Also send to <room>", gets a new
      key, so a second send never gets `conflict`. Text that the person types during a send stays in
      the box.
    - A new reply moves the list to its end when the list showed its end, and after an own send.
    - Escape closes the view when the box is empty. With a typed reply, Escape does nothing, so one
      key never deletes a reply. The close gives the focus back to the button that opened the view,
      or to the box of the room, after the room shows again. A load that fails shows "Try again", which
      gets the focus. A thread whose first message was deleted shows a note in place of the box. A
      reply above the limit of characters disables the send, with a note of the excess.
    - On a narrow screen, the room under the view is hidden, so the room is not read: no read marker
      moves while the view shows.
    - **Follow and read marker.** Each read of `chat.list_replies` brings the state of the person
      (`follow`). The header has "Follow" or "Following" (`aria-pressed`), which calls
      `chat.follow_thread`. An own reply makes the person follow, as the room does.
      - While the view shows and the page is visible, each reply of a different principal after the
        marker moves the marker to the newest reply (`chat.mark_thread_read`). A failure keeps the
        marker, and the next reply tries again.
      - The first read fixes the line "New" before the first new reply (`firstUnread`, the rule of the
        unread count of the server). The line stays while the view shows, also after the marker moves.
      - The marker goes to the newest reply that shows (`seq`), not to the newest reply of the server.
        So a reply whose socket event is late stays new.
      - The follow and the marker are two parts (`createFollowKeeper`). An own call adds 1 to the count
        of its part at its start and at its end, so an answer that started during the call does not show
        that part. The answer of the own call sets its part, unless an own reply changed it during the
        call. Then the order of the two on the server is not known, so the view reads the state again
        after both. A read sets each part that had no own change since the read started. So a read of the marker never hides a change of the follow.
    - **Actions.** Each message of the view, the first message and each reply, is a row of the room
      (`MessageItem.tsx`, which the room list uses too). It has the same actions: the quick reactions and
      the list of emoji, change (the author only), delete (the author, or an owner of the room, after a
      confirmation), the earlier versions (owners and admins of the organization), and a link from the
      author to the profile. A change can remove files of the message, as in the room. It sends only the
      parts that the person changed.
      - The view shows the answer of the room (`receive`). A delete has no message in its answer, so the
        view reads the changes of the thread. The socket of the room brings each change to each other open
        view.
      - A refused change opens the edit box again with the new text and files. A refusal shows its reason under the
        first message. The edits of one message go one at a time, in order (`createCallLine`), so the
        room gets the newest edit last.
      - **Copy a link** of the first message gives the link of the room to that message. Of a reply, it
        gives the link to the reply (see the links below). The time of each message shows its day too
        (`fullDates`), because the view has no line for each day.
      - Escape in a dialog of the view (a delete, the earlier versions, the list of emoji) closes that
        dialog only. The list of emoji finds its space in the scroll area of the view too.
    - A reply takes files and shows files and link previews, as a message of the room does. The files
      of a reply stay in the box while a send runs. The X of a chip is off during the send. When the
      view closes, an upload that runs stops, and a file that is in the drive goes to the trash, except
      a file of a send (see the X of a chip below). Escape does not close a view that has files in its
      box.
    - **Draft.** The reply in the box stays after a close of the view and after a reload. It is in the
      store of the drafts of the rooms (`drafts.ts`), with the key `<room id>/<first message id>`
      (`threadDraftKey`), so a sign-out removes it too. A send removes it. Text that the person typed
      during the send stays. The store loses the draft only while it has the sent reply, so a send that
      ends after a close of its view keeps the newer draft of a view that opened later. The files and "Also send to <room>" do not stay.
    - Known limits, for the next parts: the view keeps each
      reply that it read, so a thread that the person reads far back keeps many rows
      ([jaredwray/soldock#138](https://github.com/jaredwray/soldock/issues/138)).
  - A socket that fails opens again after a wait. The wait starts at half a second, doubles after
    each failure up to 15 seconds, and has a random part. A ping each 25 seconds finds a connection
    that stopped without a close. When the tab shows again, or the network comes back, the page
    tests the socket at once.
  - The page opens no new socket when the server ends it: the person signed out, or is not a member
    of the room now. The page then reads the room list again.
  - **Stars.** The header of a room has a star button for a member: **Star** puts the star of the
    person on the room (`chat.star_room`), and **Remove star** removes it. The button changes at
    once and is pressed (`aria-pressed`) while the star is set. After a refusal, it goes back and a
    toast shows the problem. A click while a call runs waits for that call, so the calls reach the
    room in the order of the clicks, and no click gets lost. The events socket brings the star to
    each other page of the person.
    - Known limit: for a person with more than 100 rooms, a room after the first 100 leaves the list
      when its star goes away. The open room then loads again, and its list goes back to the newest
      messages.
  - The room list comes from `chat.list_rooms`, and then from the events socket of the person
    (`/ws/events`, `roomList.ts`). The sidebar shows the first 100 rooms. When the person has more
    rooms, the page also reads the first page of `chat.list_rooms` with `view: "starred"`. It then
    keeps those rooms (at most 100) after the first 100. The socket sends each changed room as `chat.list_rooms` returns
    it, and the page puts it at its place. After each connect (`hello`), the page reads the list
    again. A read can answer after an event, so the page keeps each change of the socket that came
    after the start of the read.
    The event `chat.threads` does not change the rooms. It adds 1 to `threadsTick`, as each read of the
    room list does, and the Threads view and its count read the threads again.
  - **The Threads view** (`/chat/threads`, `ThreadsView.tsx`). "Threads" at the top of the sidebar opens it.
    - The count of "Threads" is `unread_threads` of `chat.list_threads` (`filter: "unread"`), at most 99+.
      It reads again with each change of `threadsTick`.
    - The view shows the threads that the person follows, newest reply first, 20 at a time, with "Show
      more". Each change of `threadsTick` reads the list again, in pages of at most 100 until it has at
      least the threads that show, so "Show more" pages stay.
      While the first fill of the server continues, a page has no threads and a cursor: the view asks
      again, at most 10 times.
    - A list that does not load shows the reason and "Try again". A "Show more" that fails keeps the list
      and shows its reason under the button. An answer of an older read never replaces a newer list.
    - A first message with only files shows the number of its files on its card.
    - Each card has the room, the start of the first message (`chat.list_replies` with `limit: 1`, again
      after a new reply or a new `version` of the room, so an edit or a delete of the message shows), the
      number of replies, the time of the newest reply, and the new replies. A card whose read failed
      reads again with the next read of the list that loads, and never by itself: the failure is a ref,
      so a failure or a success starts no read. A refresh of several pages can bring a thread two times
      while threads move, so the view keeps each thread one time.
    - A card opens the thread in the view of a thread at the right, as in a room. That view moves the read
      marker, so the card loses its count after the next `chat.threads` event. Each change of
      `threadsTick` tells the open thread to read its changes. The close gives the focus back to the card.
    - The view has no members of the room, so the @ list does not put the members first. The server checks
      each mention.
    - The open thread has the socket of its room (`useRoomWatch`), so the edits, reactions and deletes of
      other people show at once, as in the room.
  - **Activity.** "Activity" at the top of the sidebar of Chat opens the filter **Chat** of
    [Activity](#activity) (`/activity/chat`). The
    sidebar shows no count: the badge of the rail has the count.
  - While the events socket is connected, the page reads the list each minute only, as a net for
    a lost event. While it is not connected, the page reads the list each 4 seconds while the tab
    is visible, and on window focus.
  - A sign-out closes the events socket at once. The page then reads the list, gets the refusal,
    and shows the sign-in page.
  - When the `version` of the open room in the list is higher than the version of the page, the
    page calls `chat.list_messages` with `changed_after`. So the open room is current also while
    its socket is not connected.
  - A sync that fails runs again after the next room list, also when the version did not change.
  - An open room is read while the person looks at its newest messages: the tab shows, the list
    is at its end, and the list is at the newest messages of the room. The page then calls
    `chat.mark_read` with the `seq` of the last message, one time for each new message. A message
    below the part of the list that shows is not read. The open room has no dot in the sidebar:
    the button to the newest messages tells about its new messages.
  - A room that the page showed before opens with its last list at once (`roomCache.ts`). The
    load of the room then replaces the list.
    - The cache is in the memory of the page, for 20 rooms. It has the newest messages of each
      room, not a list that was at older messages. A reload of the page has no cache.
    - Until the load, the list can be behind the room. The page then does not mark the room as
      read, shows no **New messages** line, and does not read older messages.
    - A send before the load shows at once and waits in the outbox. Its call starts after the
      load, as for a list that is not at the newest messages: before the load, the list cannot
      take the stored message, and the message would go away until the load.
    - A list is for one person. A sign-out, and a sign-in as a different person, remove each
      list. A room that does not load, and a room that the person is not a member of now, lose
      their list, also when the page left the room before the answer of the server.
  - A path with the seq of a message after the room, `/chat/{room}/{seq}`, is a link to that
    message (`chatPath` in `routes.ts`).
    - The list goes to the message after the load of the room, puts it in the middle, and marks
      it with a color that goes away in some seconds.
    - A message that the list does not have comes with the page of messages up to it and the
      page after it: two calls of `chat.list_messages`, with `before` and with `after`
      (`toMessage` in `pager.ts`). The list is then not at the newest messages.
    - A room that does not have the message shows its newest messages.
    - Each message that the room has, and that is not deleted, has the action **Copy a link**,
      which puts the link on the clipboard.
    - **A link to a reply** (`/chat/<room_id>/<seq>/<reply seq>`): a reply is not in the room list, so
      its link has the seq of the first message of its thread, then the seq of the reply.
      - The room goes to the first message and marks it, as for a link to one message. Then the view of
        the thread opens at the reply.
      - The view reads older pages until it has the reply, at most 20 (`LINK_PAGES`: 1,000 replies).
        Then it goes to the reply and marks it, and a new reply does not move the list to its end.
      - A seq that is not a reply of the thread opens the thread and marks nothing.
      - Each visit of a link goes to the reply again. So Back to the link, after the room link of the
        sidebar, scrolls the open thread to the reply.
    - The link has no access of its own. The server gives the messages only to a member, as for
      each other read.
  - **Reactions** (`Reactions.tsx`, `emoji.ts`). The reactions of a message show under its text:
    one button for each emoji, with its count. A button of an emoji that the person used is
    pressed. A click adds or removes the reaction of the person. The title of a button has the
    names of the first 10 principals.
    - **Quick reactions** (`frequentEmoji.ts`): the actions of a message start with the 3 emoji
      that the person uses most. A click adds the reaction, or removes it when the button is
      pressed. The browser counts each reaction that the person adds. The most uses come first,
      and the most recent use first for one count. Before the person has 3 counts, 👍, ❤️ and 😂
      fill the places. The buttons show the counts of the time that the room opened, so a button
      does not move after a click. A second click of the same kind on the same emoji of a message
      while its call runs does nothing, so one reaction counts one time. A click of the other kind
      waits for that call, then goes out (`createToggleLine`). The socket of the room can show the
      reaction before the answer of its call, so a click that removes it then must not get lost.
      Known limit: the counts are in this
      browser only. A browser that refuses `localStorage` keeps no counts and shows the default
      emoji.
    - The action **Add a reaction** (an outline face) opens a list of common emoji with a search box. The
      search finds an emoji by its name and by other words. Enter takes the first result. Escape,
      a click outside and a second click on the button close the list. After a pick and after
      Escape, the focus goes back to the button.
    - The list opens below its message, or above it when the scroll area has more room there, so
      the list of the newest message is not cut off.
    - The message shows the answer of the server. The reactions of other members come through
      the socket of the room.
    - The list has about 70 common emoji. A full list of each emoji is a later step.
  - **New messages** is a line before the first message that the person did not see (`Reading`,
    `nextReading` and `startsNew` in `model.ts`).
    - When a room opens, the line is after the read marker of the person, if the room has a
      message of a different author after it.
    - The line stays while the person reads. When a message of a different author comes while
      the person does not look, the line moves before that message.
    - A send of the person removes the line.
    - The list shows no line before its first message while the room has older messages to read.
  - A round button over the end of the list goes to the newest messages. It shows when the list
    is not at its end, or not at the newest messages. It has the number of new messages below
    the part that shows. For a list that is not at the newest messages, it has "New messages"
    when the room list tells that the room is unread.
  - The box for a new message has a border with round corners. Its empty text is "Message #room",
    or "Message" and the name of the other member. The formatting buttons are at its bottom left,
    and the round send button is at its bottom right.
  - Enter sends the message. Shift+Enter makes a new line. `Ctrl+Enter` (`⌘Enter`) sends too.
  - **Files of a new message** (`attachments.ts`, `ComposerFiles.tsx`, `fileDrop.ts`). The paperclip
    at the left of the send button opens the file dialog of the browser, for one or more files. A
    paste of files, for example a screenshot, adds them too. A drop of files on the list or on the
    box adds them.
    - Each file uploads at once to the folder Chat/<room name> of the own drive (`uploadFile` with
      `roomId`, see [Uploads](#uploads)). The server makes the folders. For a direct message, the folder
      has the name of the other person.
    - Each file shows as a chip in the box: an icon, the name, and the size. While the file uploads,
      the chip shows the bytes that went out and a bar (`role="progressbar"`, with `aria-valuenow` in
      percent). A failed upload shows "Not uploaded" with the reason, a button to try again, and the
      chip gets the color of an error.
    - The X of a chip cancels an upload that runs: the server removes its parts. When the server made
      the file before the stop arrived, the file goes to the trash when the upload ends. The X of a file
      that is in the drive puts the file in the trash of Drive, because the person uploaded it only for
      this message.
    - A file of a send never goes to the trash (`take` in `attachments.ts`): the room can store a
      message whose answer got lost. This is true for the X of a chip after a failed reply, and when the
      view of a thread closes. A sign-out stops each upload and makes no call.
    - A reply that the room refused (an answer under 500) is not stored. Its files are part of no send
      again (`unmark`), so the X of a chip and a close of the view put them in the trash. A file that an
      earlier send took, whose answer got lost, stays protected, also when a later send with a different
      key gets a refusal: the room can have stored the earlier reply.
    - After the X, the focus goes to the X of the next chip, or to the box when no chip follows.
    - At most 3 files upload at the same time in the page. The other chips wait, with "0 B of" their
      size.
    - A message has at most 10 files (`CHAT_LIMITS.filesPerMessage`), and a file has at most 1 GB. The
      box tells why a file did not go in. The paperclip is off when the message has 10 files.
    - The send button works when the message has text or files, and each file is in the drive. While
      a file uploads, or after a file failed, a line under the box tells why the message does not go.
      A message never goes without a file that the person added.
    - A paste with text and files keeps the text, as in Docs: an office app puts a picture of the
      copied text on the clipboard too. A paste of only a picture, also with HTML that has its address,
      adds the picture as a file. A file manager puts the names or the paths of the copied files on
      the clipboard as text, with no HTML: such a paste adds the files (`pasteTakesFiles`).
    - During a drag of files, the list shows "Drop the files to add them to your message" in a dashed
      frame, and the box gets a dashed border. A folder in the drop does not go in, and a toast tells
      the person to drop its files. The listeners are on the window, as in Drive, so a drop on a part
      of the page that takes no files does nothing.
    - The files of a room stay in its box while the person opens a different room, and their uploads
      continue. A reload of the page loses them, also an upload that runs. A sign-out stops each upload.
    - At the send, the files leave the box, and the outbox takes the message with the files
      (`file_ids`, in the order of the chips). The message shows at once, and its files show as chips
      without a link until the room stores it. A message that waits in the outbox keeps its files after
      a reload, as it keeps its text: the files are in the drive already.
    - **Delete** on a "Not sent" message puts its files in the trash only when the server refused each
      attempt (`uncertain` is false), so the server surely does not have the message. The files of a
      message that the room can have stay in the drive.
    - A message with only files has no text. It shows no empty line of text.
  - The message in the box is the draft of the room (`drafts.ts`). It stays when the person opens a
    different room, and after a reload of the page. A send, and an empty box, remove it. The page
    keeps the drafts in `localStorage` ([Data inventory](#data-inventory)). The drafts are for
    this browser only: a different device does not have them.
  - A message shows in the list at once, in a lighter color, and the box for the message is empty
    again. The page sends the messages of one room one at a time, in the order of the sends, so the
    room has them in that order. The person can write the next message during a send.
  - Each send has an `idempotency_key`, and each new attempt of that send has the same key. So a
    lost answer does not post the text two times. The key is also the key of the row, from the send
    to the stored message, so the row stays the same row.
  - A send that fails because of the network, a failure of the server or the rate limit of the room
    gets three more attempts, after 1, 2 and 4 seconds. Then the message shows "Not sent" with the
    reason, **Try again** and **Delete**, and the next message goes. A refusal that more attempts
    cannot change, for example for a person that is not a member now, shows "Not sent" at once.
  - The socket can bring the stored message before the answer of the send. The list then shows the
    send as that stored message, at the position that the room gave it, with the key of the send.
    So the message shows one time, and it does not move when the answer arrives.
  - The stored message of a send is the message of the person whose `idempotency_key` is the key
    of the send. The room stores each message with that key (`storedOf` in `model.ts`). A message
    of a different author with the same key is not the message of a send of this page.
  - The server can store a message while the answer of its send gets lost. When the room tells of
    that message, the send did not fail: the "Not sent" row becomes the row of the stored message.
    The room tells of it in a list, a sync or the socket, also while the list does not take the
    message, for example a list at older messages (`onChanges` of `useRoom`, `settle.ts`).
  - A stored message that this page sent has the key of its send as its row key (`keys` of the
    outbox), so the row stays the same row from the send to the stored message. Each other message
    has its id. So a row key never changes when a page of messages comes, also when a different
    client of the person used the same key again after a day.
  - The messages that wait stay when the person opens a different room, and after a reload of the
    page. The page keeps them in IndexedDB ([Data inventory](#data-inventory)).
  - After a reload, the Chat page puts each message back in the line of its room, before the
    messages that the person writes after the reload. The read of the store takes a moment. Until
    it ends, at most 2 seconds, no outbox of the person starts a call, so a message that the person
    writes in that time goes out after the messages from before. When the read takes longer, the
    outboxes send, and the saved messages go into the lines when the read ends. A message that waited, or whose call ran,
    goes out again with the same key, also for a room that the person does not open. A failed
    message shows "Not sent" again.
  - A message that waited more than 12 hours does not go out by itself. It shows "Not sent", and
    the person decides. So does a message with a time in the future: the clock of the device went
    back, and the page does not know the age of the message. The room keeps an idempotency key for 24 hours, so an attempt after that
    time can make a second message.
  - Two tabs of the same person can send the same message after a reload. The two attempts have
    the same key, so the room has the message one time.
  - The messages that wait are for one person. After a sign-out, or a sign-in as a different
    person, the page removes them and sends nothing more: each later call has the session of the
    new person (`lib/account.ts`).
  - A message shows an avatar with the initials of its author, then the name in bold and the time
    on one line, and the text below. The avatar of a person is a square with round corners. The
    avatar of an agent is a circle, and an agent has an "agent" mark next to its name. The name of
    the author is a link to the profile of the author, while the directory has the author.
  - A message from the same author, on the same day and within 5 minutes, shows without the avatar
    and the name. A screen reader still gets the author and the time.
  - The first message of each day has the date above it, in a pill at the center of a line. The
    day is the day of the device.
  - The body of a message shows its formats (`MessageBody.tsx`): paragraphs, line breaks, **bold**,
    *italic*, ~~strike~~, `code`, links, bulleted and numbered lists, quotes and code blocks. A
    message without a body (from an older server, or an edit that waits for the server) shows its
    text as plain text, with its line breaks.
  - **The message box** (`ChatComposer.tsx`) is a ProseMirror editor with the schema of a message
    body (`composerSchema.ts`). It sends the body (`body`), not Markdown. The edit box of a message
    is the same editor, and opens with the body of the message.
    - The toolbar has Bold (`Ctrl+B`), Italic (`Ctrl+I`), Strikethrough (`Ctrl+Shift+X`), Code
      (`Ctrl+E`), Link (`Ctrl+K`), Bulleted list (`Ctrl+Shift+8`), Numbered list (`Ctrl+Shift+7`),
      Quote (`Ctrl+Shift+9`) and Code block (`Ctrl+Alt+C`). On a Mac, ⌘ replaces Ctrl. The toolbar
      is one tab stop, as in Mail. The toolbar, the commands and the link dialog are the code of
      the Mail editor (`createRichTextCommands`, `FormatToolbar`, `LinkDialog`).
    - Markdown shortcuts (`composerCommands.ts`): `**bold**`, `*italic*` or `_italic_`,
      `~~strike~~` and `` `code` `` at the closing mark. `- `, `* ` or `+ ` at the start of a line
      makes a bulleted list, `1. ` a numbered list, `> ` a quote, and ```` ``` ```` a code block. A
      mark in a word, such as `2*3*4`, stays text. Backspace right after a shortcut gives the text
      back.
    - **Emoji** (`emoji.ts`): `:` and two characters of a code open a list of emoji, as `@` opens
      the list of people. The code of an emoji is its name in lowercase, with `_` for each space
      (`:thumbs_up:`). The other words of the emoji find it too (`:tada:`, `:+1:`). The arrow keys
      move in the list, Enter and Tab take an emoji, and Escape closes the list. A full code with
      its closing `:` becomes its emoji, as a Markdown shortcut does. A `:` after a letter, a digit
      or a `/` starts no code, so `10:30` and `https://` stay text. The emoji are the about 70 of the
      reaction list.
    - In a list, Shift+Enter makes the next item, and on an empty item it leaves the list. In a
      code block, Shift+Enter makes a new line of code. A second Shift+Enter at the end, after an
      empty line, leaves the block. On an empty line of a quote, Shift+Enter leaves the quote.
    - In the box, each line is a paragraph, so the shortcuts work at the start of each line. In the
      body, the lines of one paragraph are hard breaks, as in the plain text form. An empty line
      stays an empty line, and empty lines at the start and at the end go. A message with two
      paragraphs (from Markdown) opens with an empty line between them.
    - A paste of HTML keeps only the nodes and marks of the schema, and links that are http, https
      or mailto. A paste of plain text keeps its lines.
    - The box refuses a send when the plain text has more than 8,000 characters
      (`CHAT_LIMITS.messageChars`), and tells how many characters are too many. The server checks
      the other limits of a body.
  - A message that waits for the server shows its body at once. A message in the outbox from
    before the box had formats goes out as Markdown: a plain text with `*` or `_` can then show
    formats. A record with a body that the contract does not take goes out as its plain text. A
    draft from before the box had formats opens as its text.
  - **Mentions.** A mention is the text `@` and the handle of a person or an agent, for example
    `@captain`. The handle is the part of the address before the `@`. When two principals have the
    same part, on two mail domains, each of them has the full address as its handle, for example
    `@ada@example.org`. The rules of handles and aliases are in `packages/contracts/src/mentions.ts`,
    so the server uses the same rules. The box puts a mention node with the id of the principal in
    the body (`insertTypedMention`), and the server makes nodes from the mentions in the text of an
    agent. A message shows a mention node as a link to the profile of its id, so the link stays right
    after a change of a handle. A principal that the directory does not have shows as text. A text
    `@handle` without a node (an older message) still shows as a mention of the directory.
    - In a message, a mention of a principal in the directory is a link to the profile of that
      principal. A mention of the person who reads has a yellow fill. A handle that the directory
      does not have stays text. An address (`ada@example.com`) has no mention. A word with `://`
      is a link, and its mentions stay text. A known handle at the start of a longer word
      (`@adaé`, `@ada_`, `@ada@other`) is not a mention.
    - A name alias finds a principal too: the first word of the display name, or the full name
      without spaces, in lowercase and without accents. For example, `@jared` and `@jaredwray` find
      "Jared Wray", also when the address is `me@example.com`. Only an alias of one principal
      counts. An alias that is a handle or the local part of an address is not an alias, so a
      handle always wins. A word for a group (`all`, `channel`, `everyone`, `here`, `room`) is
      never an alias. The list puts the handle in a new mention.
    - Known limit: an alias is in the directory of that time. When a second principal gets the same
      first name, an old mention of that name stays text.
    - The message box and the edit box of a message suggest people and agents while the
      person types `@` and a part of a name, a handle or an address. The members of the room come
      first. A principal that is not a member shows "Not in this room". The list leaves out the
      person who writes and each archived principal.
      - A typed name asks the server (`useMentionSearch`): `directory.list_principals` with the query,
        `active_only`, `order: "match"` and a limit of 100, 150 ms after the last key. The list ranks
        that page with the rules above (`rankMentions`), with the handle from the server. So one ask
        reads a bounded page, also in a directory of thousands of principals. The server puts a match
        at the start of an address or of a word of the name first, so the page has the matches that
        the ranking puts first, and no archived principal. Equal matches come in the order of their
        folded names, on the server and in the list, so the page has the best of them.
      - The members of the room (at most 500) join that page from the people of the page, with their
        handles (`typedMentionCandidates`). So a member always comes before a principal that is not a
        member with the same rank, also when the server has more matches than its page. The room asks
        for its members by their ids (`directory.get_principals`), at most 100 in each call.
      - The answer of an older query never replaces a newer one, and the last answer stays while the
        next one loads, so the list does not flash. A query without accents finds a part of each word
        of a name with accents (`garcia` finds "María García").
      - While the list of a typed name loads, "Looking for people…" shows, and a plain Enter waits. When
        the list comes, the Enter takes its best suggestion, or sends when it has none. So Enter never
        sends the half mention, and never takes a suggestion of an older list. A change of the typed
        mention drops the waiting Enter. Ctrl+Enter still sends. A failed ask, and a wait of 3 s, end
        the wait.
      - `@` alone asks for the first page of the list, in the order of the names, with `active_only` and
        a limit of 100. The members of the room come first, then the principals of that page. In an
        organization with more than 100 agents, the principals after the members are agents only.
    - The arrow keys move in the list, Enter and Tab take the selected suggestion, and Escape
      closes the list. While the list is open, Enter does not send, and Escape does not close the
      edit box. So a send after a full handle needs a second Enter. Shift+Enter still makes a new
      line.
    - The mention replaces the text from the `@` to the caret. The text after the caret stays. A
      space goes after the mention, unless a space or a mark that ends a word (`.`, `,`, `)`)
      follows it.
    - A full handle, name alias or group that the person types, and does not take from the list, is
      a mention too. It stays text in the box, and the server makes a node of it. The box shows it
      with the fill of a mention (`textMentions`), with the rules of the server: no mention in code,
      in a link or in an address, and none that touches a letter, a digit or a mention node.
    - After the people, the list has `@here` and `@channel` for their start
      (`groupSuggestions`), with "Mention each member of this room". The box puts a group node in
      the body (`insertTypedGroupMention`). The list shows the groups only when the room takes them
      (`canMentionGroups`): for an owner, and for a member of a room with at most 50 members. A
      message shows a group node as `@here` or `@channel` with the yellow fill of a mention of the
      reader, and with no link.
    - The list is above the box for a new message. Under the edit box, the list is part of the
      message list, so the message list cannot cut it off.
    - Chat reads no whole directory. Each view tells the people that it shows (`useWantPeople`).
      One store for the visit of Chat (`createPeople` in `people.ts`) asks the server for the people
      that it does not have (`directory.get_principals`). One call has at most 100 ids and 100
      handles, each list as one text with commas.
      - A message asks for its author, the principals of its mention nodes, the first 10 principals
        of each reaction, and the handles in its text (not in code or in a link). The box asks for
        the handles in its text, 300 ms after the last change. A room asks for its members.
      - The asks of one render go in one call. An answer stays until the person leaves Chat, also the
        answer "no principal". A new visit of Chat reads the people again, for example after a change
        in Admin. The store sends a failed call again after 2 s, 2 times at most. After the last
        failure, the next view that needs a principal asks again. After the person leaves Chat, the
        store sends no more calls.
      - A mention link, a typed mention in the box and the name of a reaction show when the answer
        comes. Until then, the mention is text and the name is "A member".
      - The dialogs for a direct message and for the members of a room still read each page of
        `directory.list_principals` (`listAllPrincipals`), when they open. The views that ask at the
        same time share one read. The members of the
      room come from `chat.get_room`, again after the socket tells that the room changed, after
      each reconnect of the socket, and when the room list has a different number of members.
    - Known limit: a message from before the mention nodes has its mentions as text, and each
      client finds their principals in the directory of that time. The web app shows such a text as a
      mention also in a newer message, for example a mention that the server kept as text because its
      principal cannot see a private room.
  - A message row has a fill while the pointer is on it, or while the focus is in it. Then a small
    bar at its top right shows the buttons to change and to delete the message. On a touch screen,
    a tap on a message gives the focus to its row, and the bar shows above the row with buttons of
    44px. The bar takes no width from the text. A keyboard and a screen reader get the buttons in
    each row, as on a desktop.
  - The person changes their own message in place, and deletes it after a confirmation. The owner
    of a room can delete each message. A deleted message shows "This message was deleted."
  - A change and a delete show at once, before the answer of the server. The new text shows with
    the edited mark. A deleted message shows as deleted, and the confirmation closes.
  - For an owner or an admin of the organization, the edited mark is a button. It opens "Earlier
    versions" (`EditHistoryDialog`, `chat.list_message_edits`): each earlier text with its time,
    oldest first, and the current text last. For each other person, the mark is text. The name of
    the button is "Edited. Show the earlier versions". A delete of the message while the dialog is
    open closes the dialog, because the room removes the earlier versions.
  - The edit box shows the files of the message as chips with an X. A save sends `file_ids` only when
    the person removed a file, and the body only when the text changed (`editCallFields`). A part changed
    when it differs from the part that the edit box opened with, so a change on a different device while
    the box is open stays in each part that the person did not touch. After a refusal, the box opens
    again with the text of the edit. A changed text keeps the text from before the edit as its base, so
    a second save sends it again. An unchanged text shows the text that the room had at the save, and
    takes it as its base, so a second save does not send it. An edit that
    waits behind an earlier call and replaces an earlier edit takes the parts that the earlier edit
    changed. When its call starts, it sends only the parts that differ from the message of the room. So a
    file-only edit keeps the mentions of the stored body, and a text-only edit keeps a file that a
    different device added. A message with text needs
    text, because an edit without text keeps the old text. Text of only spaces is no text. A message
    with only files keeps at least one file, so **Save** is off after the X of its last file. The edit
    box cannot add a file. After the X, the focus goes to the next file, or to the edit box.
  - Under the edit box, a note tells the author that owners and admins of the organization can read
    the text before an edit, and that a delete removes it.
  - After a refusal, the message shows as before, with a notice of the reason. For a change, the
    edit box opens again with the new body, so the person does not write it again.
  - A change or a delete has one attempt. It does not wait in an outbox, and it does not stay
    after a reload of the page.
  - The calls for one message run one at a time, in the order of the changes. When the person
    saves a second change during the call of the first one, only the newest change goes after it.
    So the room has the last text that the person saved, also when that is the first text again.
  - A refusal of an older change does not open the edit box when a newer change of the message
    waits.
  - A call that waits for an earlier call does not start after a sign-out, also when the same
    person signs in again. The page sends each call with the session of its person at that time
    (`callLine.ts`, `accountChangeCount` in `lib/account.ts`).
  - A deleted message shows as deleted from the confirmation on. It does not wait for the room to
    send the deleted message.
  - **Show older messages** gets the page before the first message, and the list stays at the same
    message. A new message moves the list to its end only when the list was at its end.
  - The page keeps 300 messages of a room at most (`history.ts`), so a long history does not
    make the page slow. The list is a part of the history without a gap.
    - When a page of older messages makes the list too long, the newest messages go out. The list
      is then not at the newest messages. It shows **Show newer messages**, which gets the page
      after the last message (`chat.list_messages` with `after`). The button to the newest
      messages gets the newest messages again.
    - While the list is not at the newest messages, a new message of the room does not go into
      it. A change and a delete of a message that shows still go in. A message that waits for the
      server does not show.
    - A send from such a list goes to the outbox at once, with the text of that moment, and the
      list goes to the newest messages. The outbox starts no call until the list is there, so the
      list can take the stored message. The message also goes out when the list does not get
      there, and when the person opens a different room.
    - While the list is not at the newest messages, a line below the list tells about the
      messages of the person that the list does not show: that a message was not sent, that
      the page got no answer for a message, that messages wait, or that the room has the new
      messages (`unseenSendsNote` in `model.ts`). So the person does not send a message a second
      time.
    - When the room tells of the stored message of a send whose answers got lost, the line tells
      that the room has the new messages. Known limit: a message that the room stored before the
      list loaded does not come in a sync. The line then tells that the page got no answer, and
      **Try again** at the newest messages gets the stored message: the send keeps its key.
    - A full list at its end drops its oldest messages when a new message comes in. When the
      person reads older messages in a full list, they stay: the new message does not go in, and
      the list shows **Show newer messages**.
    - A page has the messages as they were at its version of the room. After each page, the sync
      reads the changes after that version again (`pager.ts`, `rewind` in `sync.ts`), so the page
      does not keep an old text, and a list at the end of the room has each message.
    - The list stays at the same message when rows above it come in, go out or change, and when
      the size of the list changes. The page does this itself (`keepPlace` and `holdPlace` in
      `RoomView.tsx`), with `overflow-anchor: none`, so each browser does the same.
    - A picture or a video with a small picture has its box from the size of that small picture, so
      its row has its height before it loads. A picture or a video without one, and the picture of a
      link preview, call `holdPlace` when they get their size, so the list stays at the same message.
    - When a button of the list goes away, the focus goes to the list.
  - The header shows the icon of the room, the name and the topic on one line. At 600px and below,
    the topic is under the name. A private room has
    a lock. A direct message has the avatar of the other member. A button at the right shows the
    number of members.
  - **Files in a message** (`MessageFiles.tsx`). The files show under the text, in their order. Each
    one comes from `chatFilePath` (`/dl/chat/…`) with the session cookie.
    - A picture (`kind: "image"`) shows its small picture (`variant=preview`). The small picture gives
      the size of the box. A click opens the file in a new tab. Under the picture, a line has the name,
      the size and a download link (`fileDisplay` in `model.ts`).
    - A picture without a small picture shows the file itself in a fixed box (3 by 2), so the row does
      not move when it loads. A picture over `DRIVE_LIMITS.fileBytes` (10 MB) without a small picture
      shows as a chip, because the list would load all of it.
    - A video (`kind: "video"`) plays in the page (`<video controls preload="metadata">`), with the
      small picture as its poster, or in a fixed box (16 by 9) without one. The same line is under it.
    - Each other file is a chip with an icon, the name and the size, and the chip is a link
      `<a href=… download>`.
    - A picture or a video that does not load (its author removed the file from Drive, for example)
      shows as a chip with "The file does not load now." A new address, for example after a new small
      picture, tries again.
  - **Links in the text** (`linkParts` in `documentLinks.ts`). A web address in plain text becomes a link when the
    message shows, so an old message gets its links too. The marks that close a sentence are not part of the
    address. An address in code stays text.
  - **Links to documents** (`DocumentCards.tsx`). A link to a doc, a sheet or a folder of this Asterra shows the
    icon and the name of the document in place of its address. A text that the author gave to the link stays.
    - A card under the files shows the kind, the shared drive, and who can open the document: **Everyone in the
      organization**, **Only people with access** or **Anyone with the link**. A message has at most three cards
      (`MAX_DOCUMENT_CARDS`). A person who can share the document gets **Share**, which opens the share dialog.
    - A document that the reader cannot open shows a lock and **Secured document**, and tells the reader to ask for
      access. The server does not send its name.
    - The store of the page (`createDocumentLinks`) asks `drive.resolve_links` for the documents of one render in
      one call. While a link shows, the store asks again for an answer older than one minute. It looks each 30
      seconds, and when the page shows again. So a card follows a change of the access. Before the answer, and after a
      failed call, the text shows the address as a link.
    - A document opens in a new tab. In the Asterra app it opens in the page, because the app sends each new tab to
      the browser of the system.
    - A card that comes after the message calls `holdPlace`, as a picture does.
  - **Link previews** (`LinkPreviews` in `MessageFiles.tsx`). The server fetches the previews after the
    post, and they come later as a change of the message (socket or sync).
    - A preview is a card under the files: the name of the site, the title as a link, the description
      (three lines at most), and the picture from `chatLinkImagePath`. The page never loads the
      address of the picture on the site.
    - The texts are content from outside the organization. They are React text nodes. The link opens
      in a new tab with `rel="noopener noreferrer nofollow"`, and only an http or https address gets a
      link (`safeLinkPreviewHref`).
    - The author of the message sees an X on each preview, which calls `chat.remove_link_preview`. A
      message that waits for the server has no X (`linkPreviewCards` in `model.ts`). When the preview
      goes, the focus goes to the X of the next preview, or to the box for a new message.
  - The members dialog lists the
    members, adds a person or an agent, lets the owner remove a member, and has **Leave the room**.
    - It shows what each member can do in the room (`scopes` of `chat.get_room`, `roomScopes.ts`). Each
      member reads the room. The owner of the room has two check boxes for each other member: **Post**
      (`chat.write`) and **Add members** (`chat.add_members`). A click saves at once
      (`chat.set_member_scopes`). An owner or an admin of the organization has them in a public room. A
      different person sees **Reads only** for a member without `chat.write`.
    - The form to add a member shows only for a member with `chat.add_members`. After the person selects
      a principal, it asks what the new member can do, with the rights of its kind selected
      (`offeredRights`): a person can post and add members, and an agent can post. The form does not offer
      **Post** to a person who cannot post: a member gives only what its membership has.
    - The toast names what the new member can do in the room. For an agent, the membership alone decides:
      nothing changes on its account.
    - A member without `chat.write` has no box for a message. The room says **You can read this room. The
      owner of the room can let you post.**
    The owner changes the name and the topic in a second dialog.
  - A public room that the person did not join shows **Join the room**, not its messages.
  - This layer shows the first 100 rooms of the person, and at most 100 rooms with a star after them.
  - Chat is a separate chunk, as Drive is.
- **Dialogs.** A confirm dialog for a dangerous action, for example "Revoke token", puts the first
  focus on Cancel.

## Activity

**Activity** in the rail opens one feed of the notifications of Chat, Mail, Drive and Calendar
(`src/features/notifications/`). The page calls only `notifications.list` and `notifications.mark_read` for the
feed ([`notifications`](../dock/src/notifications/README.md)).

- **The badge.** The link of the rail shows the unread count, with 99+ above 99. Its accessible name has the
  count. `useNotificationCountsFeed` in the shell keeps the counts (`src/lib/notificationCounts.ts`). It reads
  `notifications.changed` and `hello` from the events socket. It reads the counts again after a reconnect and
  when the tab shows again.
- **Filters.** **All**, **Unread**, **Needs your decision**, **Chat**, **Mail**, **Drive** and **Calendar**. Each
  filter is a link with its own path (`/activity/<filter>`), and the current filter has `aria-current`.
  **Needs your decision** shows the decision count.
- **An item.** Each item shows the actor, what happened, its product, the preview and the time. An unread item
  has a border in the primary color, and its accessible name ends with ", unread".
- **An item that opens.** An item of a message or of a calendar reminder is a button. A click marks the item
  read and opens the message, its thread, or the week of the event.
- **A decision item.** An item of the kind `member_request` or `share_request` has **Approve** and **Deny**
  (`chat/RequestActions.tsx`). An item of the kind `mail_approval` has **Approve**, **Reject** and **Review and
  edit** ([`DraftActions.tsx`](src/features/mail/DraftActions.tsx)). One call of `mail.list_pending_drafts` gives
  the subject and the recipients of each mail. A decision removes the item and loads the counts again. After
  `not_found` or `conflict`, the item goes off the list too. The id of a request is `request_id` of the item.
- **Mark all read.** The button in the header marks all the items that the person sees.
- **States.** The page shows a line while it loads, a text for each filter when it has no item, and an error
  with **Try again**. **Load more** reads the next page.
- **Fresh items.** A `notifications.changed` event and each new socket (`hello`) load the items of the page again:
  as many as the page shows, at most 100. As a net for a lost event, the page also loads again each minute while
  the tab shows, and each 5 seconds while the events socket is not connected.
- **A change of account.** A sign-out, or a sign-in as a different person in the same tab, clears the counts and
  reads them again. The counts of one person never show for a different person.
- **Phone.** At 600px and below, the filters scroll in one row, and the time of an item goes on its own line.
- **Mail › Approvals.** The view and its badge stay. The two pages read the same drafts.

## Design

The look follows [Ember](https://github.com/NYLLON-SOFTWARE/ember-cloudflare) (MIT): neutral grays,
ink for the main action, thin borders and almost no shadows. The app does not use the name, the logo
or the app icons of Ember. The CSS is plain CSS with custom properties. The app has no CSS framework
and no component library.

The navigation rail, sign-in, setup, and OAuth pages use the same [Asterra mark](../../docs/README.md#asterra-logo).
The app shows a black A in light mode and a white A in dark mode.
A sheen crosses both strokes. The mark stays still when the device requests reduced motion.

### Tokens

The tokens are at the top of [`src/styles.css`](src/styles.css). The light values are on `:root`. The
dark values are on `:root.dark`.

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--background` | `#ffffff` | `#171717` | The canvas: the content of a page, the header row, dialogs |
| `--foreground` | `#171717` | `#f5f5f5` | Text, the current row, the set star |
| `--surface` | `#fafafa` | `#1c1c1c` | The body, the rail, the sidebar, nested cards, chips |
| `--hover` | `#f2f2f2` | `#282828` | The hover and the current fill of a row, a menu item or a button |
| `--row-hover` | `#f8f8f8` | `#202020` | The hover of a row on the canvas |
| `--card`, `--popover` | `#ffffff` | `#1c1c1c` | Cards, menus and the account panel |
| `--border` | `#e5e5e5` | `#343434` | Each divider line |
| `--input` | `#d4d4d4` | `#404040` | The border of a text field |
| `--muted-foreground` | `#6b6b6b` | `#a3a3a3` | Secondary text and icons that are not current |
| `--primary`, `--primary-hover`, `--primary-foreground` | `#171717`, `#2e2e2e`, `#fafafa` | `#f5f5f5`, `#dedede`, `#171717` | The main button and the account avatar |
| `--ring` | `#737373` | `#a3a3a3` | The border and the ring of a text field with the focus |
| `--focus` | `#171717` | `#f5f5f5` | The 2px focus outline of each other control |
| `--link` | `#0066ef` | `#43abff` | Text links |
| `--positive` | `#166534` | `#4ade80` | Success text |
| `--negative` | `#b91c1c` | `#fca5a5` | Error text |
| `--destructive` | `#b91c1c` | `#b91c1c` | A destructive button and an error toast, with white text |
| `--warning` | `#daa038` | `#efb146` | The icon of a warning. The text of a warning is `--foreground` |

- `--positive-soft`, `--negative-soft` and `--warning-soft` are fills. `color-mix()` makes them from
  the color and `--background`.
- `--control`, `--control-hover`, `--control-border` and `--field` are the fills of buttons and text
  fields. They have dark values, so a component needs no rule for dark mode.
- Radii: `--radius` 10px (cards, dialogs, rail items), `--radius-md` 8px (buttons, fields, rows,
  menus) and `--radius-sm` 6px (menu items, chips). Only badges, the switch and avatars are round,
  and in Chat the date pill and the send button. The avatar of a person next to a chat message is
  a square with a radius of 6px.
- Shadows: `--shadow-xs` (buttons, fields), `--shadow-menu` (menus, toasts) and `--shadow-dialog`.
  The rail, the sidebar, the drawer, cards and rows have no shadow.
- Sizes: `--rail-width` 80px, `--sidebar-width` 280px (230px from 901px to 1100px) and
  `--header-height` 60px (56px at 900px and below).
- Text: 14px for the interface, 17px with weight 650 for the title of a page and of a sidebar, 12px
  for headings in a sidebar and for counts.
- Use a token for each color. The two fixed colors are the white behind a QR code and behind the
  HTML of a message.

### Contrast

Each text color has a contrast ratio of 4.5:1 or more on each fill behind it, in the two modes. The
lowest ratio is `--muted-foreground` on `--hover`: 4.76:1 in light mode and 5.84:1 in dark mode.

Known limit: the border of a text field (`--input`) has a ratio of 1.48:1 on the canvas in light mode
and 1.73:1 in dark mode. This is less than the 3:1 of WCAG 1.4.11. Each field has a visible label.
With the focus, the border changes to `--ring`, which has 4.74:1 in light mode and 7.11:1 in dark mode.

### Appearance

[`src/lib/appearance.ts`](src/lib/appearance.ts) keeps the Light, Dark or System choice.

- The choice is in `localStorage`, with the key `soldock:appearance`. A missing value or an unknown
  value gives System. If the browser refuses the storage, the app follows the device.
- The module sets the `dark` class, `data-appearance` and `color-scheme` on `<html>`.
- `main.tsx` applies the choice before the first render. The CSP has `script-src 'self'`, so
  `index.html` has no inline script.
- Before the script runs, `<html>` has no `data-appearance`, and the page shows only the body. A media
  query in `styles.css` then gives the dark body color to a dark device, so the page does not flash white.
- The choice is a display setting of one browser. Thus it has no operation in `packages/contracts`.

### Icons

The icons are from [Iconoir](https://iconoir.com) 7.12.1 (MIT): a 24px grid and a 1.5 stroke.

- [`src/lib/iconoir/`](src/lib/iconoir/) has the SVG file of each icon, byte for byte, and the
  license of Iconoir. Biome does not examine these files.
- [`src/lib/icons.tsx`](src/lib/icons.tsx) has the paths of each file. `Icon` draws them in the
  current color. A set star shows `iconoir/solid/star.svg`.
- `test/icons.test.ts` compares the output of `Icon` with each file. It also fails when a file has
  no icon.
- To add an icon: copy its file from the `iconoir` package of the same version, add its paths to
  `icons.tsx`, and add its name to the table in the test.
- Iconoir has no icon for some actions. Reply all uses `reply-to-message`, Move uses `drag`, and
  Inbox uses `mail-in`. The number formats and the functions menu of Sheets show text: `$`, `%`,
  `.0`, `.00` and `Σ`.

### Select

The app does not use the native `<select>` element. The browser draws the list of a native select,
so that list does not look like the app. [`src/lib/Select.tsx`](src/lib/Select.tsx) is the control
for each value that the user selects from a list.

- The control is a button with the `combobox` role. It shows the value and a chevron. With the
  `input` class, it looks like a text field. When no option has the value, the button shows a
  placeholder in `--muted-foreground`.
- The list is a `listbox` on `--popover`, with `--shadow-menu` and a radius of 8px. The current
  option has the `--hover` fill, and the selected option has a check mark. An option can show muted
  text after its label, for example the address of a person.
- The focus stays on the button. `aria-activedescendant` gives the current option. The keys follow
  the select-only combobox of the WAI-ARIA Authoring Practices:
  - The arrow keys, Enter and Space open the list. Home and End open it at the first or the last
    option. A letter opens it at the first option that starts with that letter.
  - In the list, the arrow keys, Home, End, Page Up and Page Down move between the options. A
    letter goes to the next option that starts with it. A word goes to the option that starts with
    that word.
  - Enter, Space and a click select the current option. Escape and Tab close the list and keep the
    value.
  - The keys and the pointer skip a disabled option.
- The list has a fixed position under the button, or over it when the window has more room there.
  The list goes into the open `<dialog>` of the button, or else into `<body>`. Thus a modal dialog
  does not make it inert, and a container that scrolls does not cut it.
- [`src/lib/listbox.ts`](src/lib/listbox.ts) has the keyboard model as pure functions.
  `test/listbox.test.ts` tests it.
- At 900px and below, and for a touch screen, the button and each option are 44px high or more.

### Layout

- The canvas (`--background`) has the content. The rail and the sidebar are on `--surface`, with a
  1px line between the parts. The content is not a card.
- A sidebar row is 36px high with a radius of 8px. The current row has the `--hover` fill.
- In the mailbox tree, the folders and the labels of a mailbox are to the right of a 1px line under
  the icon of the mailbox. Only the open view has a fill.
- The main action of a sidebar (Compose, New, New room) is one `--primary` button with the full width.
- The app has one breakpoint for the drawer: 900px. At 900px and below, and for a touch screen
  (`pointer: coarse`), each control is 44px or more and text fields have 16px text. A checkbox keeps
  its size: the label around it is the 44px target.
- iOS zooms in on a text field with text smaller than 16px, and the app loads no page between its routes. The
  zoom then stays, and each page goes out of the right edge of the screen. So a field with no class has 16px
  text on touch too. A rule that sets a smaller size on a field needs a 16px rule for touch.
- A second breakpoint, 600px, is for a phone: the header row then has room for one title and for
  icon buttons. No page scrolls sideways at 320px.
- `index.html` sets `viewport-fit=cover`. A part that touches an edge of the screen adds
  `env(safe-area-inset-*)` to its padding.
- Toasts are at the bottom right, because the account button is at the bottom left.
- Settings and Admin use panels: a heading (`.panel-title`), a muted line (`.panel-note`), and a
  card on the surface (`.panel-card`) only for a list or a form. In an open Admin card and in a part
  of the page of a member, which are on the surface, that card is a box on the canvas color. Sign-in,
  setup and Connect use one card of 440px (600px for Connect) on the surface (`.auth-card`), with
  fields and buttons 42px high.

## Services that are off

An owner or an admin turns a service on or off in **Admin › General**. The server refuses each call to a service that is
off, so these rules only keep the app from links that cannot work ([`services.ts`](src/lib/services.ts)).

- `account.whoami` gives the list of the services that are on. A saved answer without the list means each one.
- The rail shows only the products that are on. `/` and the mark of Asterra go to the first of these that is on: Mail,
  Chat, Calendar, Drive, Meet. When each one is off, they go to Activity.
- A page of a service that is off shows [`ServiceOff.tsx`](src/shell/ServiceOff.tsx). For an owner or an admin, it has a link to Admin › General.
- While Meet is off, a room has no call button, and an event gets no new Meet link. While Drive is off, a message gets no files.
  While Mail is off, an event gets no new attendee by mail. While Chat is off, a profile has no message button and no status.
- An open page follows a change. A refusal with `service_disabled` reads the list again, at most once in 5 seconds.
  While a service is off, the focus of the window reads it too.

## Uploads

[`src/lib/upload.ts`](src/lib/upload.ts) uploads a file to Drive. Drive and Chat use it.

- A file with content goes in parts (`drive.create_upload`). Each upload has one random idempotency
  key, and each attempt of the call sends the same key, so a lost answer starts no second upload. The
  browser sends the raw bytes of each part with a PUT to `driveUploadPartPath`, through
  `XMLHttpRequest`, which gives the progress in bytes. The request has the session cookie, and the
  browser sends the `Origin` of the page, which the server needs for a change.
- A file of 0 bytes goes with `drive.upload_file`, because an upload in parts needs at least one byte.
- At most 3 files upload at the same time in the page, from Drive and Chat together. The other files
  wait in a queue (`createLimiter` in [`limiter.ts`](src/lib/limiter.ts)). So 10 files of a message do
  not send 30 parts at the same time.
- At most 3 parts of a file go at the same time. A part that fails because of the network, a failure
  of the server or the rate limit goes again after 1, 2 and 4 seconds. The other parts continue. A PUT
  that sends nothing for 60 seconds, or gets no answer 60 seconds after its last byte, stops and goes
  again in the same way. After a part failed each attempt, the upload reads the parts that the server
  has (`drive.get_upload`) and sends only the others, two times at most.
- Then `drive.complete_upload` makes the file. It goes again after a failure, because a second call
  gives the same file. When each attempt fails, the upload reads its state: when the server made the
  file and the answers got lost, the upload gives that file (`drive.get_item`). So "Try again" makes no
  second file.
- A refusal that a new attempt cannot change stops the upload at once. A failed upload, and an upload
  that the person cancels (the signal), call `drive.abort_upload`, so the server removes the parts. A
  new attempt starts a new upload.
- A completion that runs when the person cancels can make the file. The upload then gives the file
  without a small picture, and the caller puts it in the trash: the X of a chip in Chat, and Cancel in
  Drive.
- When the page closes (`pagehide`), it sends `drive.abort_upload` for each upload that runs, as a
  `keepalive` request that continues after the page. This is the best that the page can do.
- The server keeps at most 20 open uploads for each principal and drive
  (`DRIVE_LIMITS.openUploads`). An upload that the page could not stop, for example after a crash of
  the browser, goes away with its parts after 24 hours (`DRIVE_LIMITS.uploadTtlMs`).
- The upload sends no `sha256`: a browser can hash a file only when it holds all of it in memory.
- The progress is the sum of the parts that the server has and of the bytes that went out of each
  other part. A part that fails goes back to 0.
- **Small pictures** ([`filePreview.ts`](src/lib/filePreview.ts)). The browser makes a small picture
  while the parts go, and the upload sends it with `drive.set_preview` before it ends. A chat message
  keeps the facts of a file at the time of the post, so the small picture must be there first.
  - Only a PNG, JPEG, GIF, WebP or AVIF picture of at most 20 MiB, and an MP4 or WebM video, get a try
    (`wantsPreview`). The browser decodes all of a picture, so a larger picture gets none. Most
    browsers cannot draw TIFF or HEIC.
  - The page makes one small picture at a time.
  - A picture goes through `createImageBitmap`, which follows the EXIF orientation as the server does.
    A video loads from a `blob:` address in a `<video>` element, and the frame at 1 second (or at the
    middle of a short video) goes on a canvas.
  - The small picture has at most 640 pixels on each side. Its height comes from its width with the
    rule of the server (`previewSize`), so the server accepts its shape. A picture that is more than
    640 times as high as it is wide gets none.
  - It is WebP, or JPEG on white when the browser cannot write WebP, at most 256 KiB.
  - Each failure (a type that the browser cannot decode, more than 15 seconds, a refusal of the
    server) gives no small picture, and the file works without it. After 15 seconds, the video element
    stops its load and its `blob:` address goes.

## Routes

The router is a small module on the History API ([`src/lib/router.tsx`](src/lib/router.tsx)). The
dock Worker serves `index.html` for each app path, so a deep link works on reload. The first segment of
each app path is in `APP_PATH_SEGMENTS` of `@asterra/contracts` (`isAppPath`). The Worker gives `index.html`
the status `404` for each other path, and `parseRoute` gives "not found" there. A visitor who is not signed
in gets a "not found" page there too, not the sign-in page or the setup page ([`App.tsx`](src/App.tsx)). A
new page with a new first segment needs its segment in that list.

A visitor who is not signed in and opens the path of a doc or a sheet gets the public page of the document, when
its owner opened it to each person with the link ([`PublicDocumentPage.tsx`](src/features/public/PublicDocumentPage.tsx)).
The page is read-only. It uses the public routes of the server and sends no cookie. **Sign in** goes to the sign-in
page. Each other document gives the sign-in page at once, so the page does not tell that a document exists. A
session that ended, and a sign-out, also give the sign-in page.

| Path | Page |
| --- | --- |
| `/` | Goes to `/mail/inbox` |
| `/mail` | The overview of Mail, for a person with more than one mailbox. Each other person goes to `/mail/inbox` |
| `/mail/<view>` | The thread list of a view: `inbox`, `snoozed`, `starred`, `sent`, `spam`, `trash` or `all` |
| `/mail/<view>/focus`, `/mail/label/<lbl_id>/focus`, `/mail/search/focus?q=<query>` | Focus: the conversations of that view, one at a time. Spam and Trash go to their list |
| `/mail/label/<lbl_id>` | The thread list of a user label |
| `/mail/search?q=<query>` | The search results |
| `/mail/<view>/<thr_id>`, `/mail/label/<lbl_id>/<thr_id>`, `/mail/search/<thr_id>?q=<query>` | One thread, opened from that view |
| `/mail/settings` | The settings view of the own mailbox: AI, the Screener, auto delete, access, approvals, the default address and the signature |
| `/mail/screener`, `/mail/screener/history` | The Screener view of the own mailbox: the senders that wait, and the decisions |
| `/mail/approvals`, `/mail/approvals/log`, `/mail/approvals/<drf_id>` | The mail that waits for the approval of the person, the mail of the person that waits, the draft log for an owner or an admin, and the review of one draft. Only under the own mailbox |
| `/mail/team/<tmb_id>/…` | The same views, threads, settings and Screener, in a team mailbox. `/mail/team/<tmb_id>` goes to its inbox |
| `/mail/person/<prn_id>/…` | The same views, threads, settings and Screener, in the mailbox of a person who lets the person use it. `/mail/person/<prn_id>` goes to its inbox |
| `/mail/agent/<prn_id>/…` | The same views, threads and settings, read only, in the mailbox of an agent, for an owner or an admin. `/mail/agent/<prn_id>` goes to its inbox |
| `/admin` | Goes to the first section of Admin that the person can use |
| `/admin/<section>` | One section of Admin: `general`, `members`, `shared-mailboxes`, `shared-drives`, `chat`, `mail`, `domains`, `ai` or `meet` |
| `/admin/members/<prn_id>` | The page of one person, agent or service account in Admin › Members |
| `/connect/<oar_id>` | The approval page of an OAuth request from an MCP client |
| `/drive` | The root of the own drive |
| `/drive/folders/<prn_id>/<itm_id>` | A folder, in the own drive or in the drive of somebody else |
| `/drive/shared`, `/drive/recent`, `/drive/starred`, `/drive/trash` | The other views of Drive |
| `/drive/search?q=<query>` | The search results of Drive |
| `/docs/<prn_id>/<itm_id>` | The editor of one doc |
| `/sheets/<prn_id>/<itm_id>` | The editor of one sheet |
| `/calendar` | Calendar: the week of today |
| `/calendar/person/<id>/<view>/<date>` | Calendar: a period of the calendar of a person who lets the person schedule |
| `/calendar/week/<date>`, `/calendar/month/<date>` | The week or the month that holds the date (`YYYY-MM-DD`) |
| `/meet` | Meet: a new meeting, or open a link |
| `/meet/<code>` | The page of one meeting, with or without a session |
| `/chat` | The home page of Chat: the followed threads, the unread and the recent conversations, the mentions and the drafts of the person. No room is open |
| `/chat/<rm_id>`, `/chat/<dm_id>` | One room, or one direct message |
| `/chat/threads` | The Threads view: the threads that the person follows |
| `/chat/saved` | Saved messages and personal reminders |
| `/chat/drafts` | Server-synced drafts and scheduled messages |
| `/chat/search` | Search across rooms |
| `/activity` | Activity: the notifications of each product |
| `/activity/<filter>` | Activity with one filter: `unread`, `decisions`, `chat`, `mail`, `drive` or `calendar` |
| `/people/<prn_id>` | The profile of a person or an agent, a page of the workspace |
| `/settings` | Goes to the Account section of Settings |
| `/settings/<section>` | One section of Settings: `account`, `notifications`, `security` or `api-keys` |

Each view uses one search query: Inbox `in:inbox`, Snoozed `in:snoozed`, Starred `is:starred`,
Sent `in:sent`, Spam `in:spam`, Trash `in:trash`, All mail an empty string, and a user label `label:"<name>"`.

## Layout

| Path | What |
| --- | --- |
| [`index.html`](index.html) | The page shell. Its root element has `data-asterra-shell`, which the dock tests and the smoke check look for |
| [`public/_headers`](public/_headers) | The security headers. Cloudflare static assets apply them to each response |
| [`public/robots.txt`](public/robots.txt) | Tells each crawler to stay out: an instance is a private workspace |
| [`public/favicon.svg`](public/favicon.svg), [`public/favicon.ico`](public/favicon.ico) | The icon of the site. The `.ico` file (16, 32 and 48 px) is for a tool that asks only for `/favicon.ico`, for example a password manager |
| [`src/main.tsx`](src/main.tsx) | The entry point |
| [`src/App.tsx`](src/App.tsx) | Boot and the session state |
| [`src/routes.ts`](src/routes.ts) | Route parse and path functions |
| [`src/shell/`](src/shell/) | The signed-in frame: the rail, the account menu with the Appearance choice, the search box, the header row of a page, the header of a sidebar, and the sidebar of a page with sections (Admin and Settings) |
| [`src/features/auth/`](src/features/auth/) | The sign-in page and the `/auth/*` calls |
| [`src/features/mail/`](src/features/mail/) | Mail: data hooks, sidebar, toolbar, thread list, thread view, composer, shortcuts, and the overview with its pure rules (`overview.ts`) |
| [`src/features/admin/`](src/features/admin/) | Admin: the side navigation, the directory, the page of each member, the create form, the MCP endpoint banner, the agent panels with their OAuth connections, the service account panels (details, permissions, access and activity), the sign-in help, the team mailboxes, the email domains and the Web Push card of Chat |
| [`src/features/connect/`](src/features/connect/) | The OAuth approval page, and the pure rules of its first values in `connect.ts` |
| [`src/features/drive/`](src/features/drive/) | Drive: the sidebar, the item list, the menus and dialogs (new folder, rename, move, share, versions, preview), the data hooks, the pure rules in `model.ts`, the upload queue in `uploadQueue.ts`, and the document header that the editors share |
| [`src/features/docs/`](src/features/docs/) | Docs: the schema (the document model of `@asterra/contracts/doc-model` with DOM rules), the commands, the connection to the server (`live.ts`, and `livePlugin.ts` with the local steps and the cursors), the paste of Markdown (`markdownPaste.ts`), the editor and the page. For images: the store of the images of a doc (`images.ts`), the geometry (`imageModel.ts`), the commands (`imageCommands.ts`), the view of an image (`imageView.ts`), the plugin for a drop and a paste (`imagePlugin.ts`), the toolbar and the dialogs |
| [`src/features/comments/`](src/features/comments/) | The comments of docs and sheets: the panel, the box for a comment, the parts of a suggestion, the reads of the threads (`threadReader.ts`) and the rules of the panel (`commentsModel.ts`) |
| [`src/features/versions/`](src/features/versions/) | The version history of docs and sheets: the dialog and the rules of its list |
| [`src/features/sheets/`](src/features/sheets/) | Sheets: the store with the tabs and the save queue, the toolbar, the grid, the formula bar, the tab bar, and the pure modules for cell names, the selection, clipboard text, the cells of the grid, the formats of cells and the formulas of the Σ menu |
| [`src/features/calendar/`](src/features/calendar/) | Calendar: the page and its toolbar (`CalendarApp.tsx`), the week, month and agenda views (`views.tsx`), the drags of the week view (`gridDrag.ts`), the event dialog (`EventDialog.tsx`), the load of a period and its live update (`data.ts`), the catch-up from the cursor of the change feed (`sync.ts`), and the pure rules for the days of a period, the parts of an event on each day, the columns of overlaps, the range of a drag and the form of an event (`model.ts`) |
| [`src/features/chat/`](src/features/chat/) | Chat: the sidebar, the room view, the dialogs (new room, public rooms, new direct message, members, name and topic), the message box with its toolbar, Markdown shortcuts and suggestions of a mention (`ChatComposer.tsx`, `composerSchema.ts`, `composerCommands.ts`), the files of a new message (`attachments.ts`, `ComposerFiles.tsx`, the drop in `fileDrop.ts`), the files and the link previews of a message (`MessageFiles.tsx`), the focus after the X of a chip (`focusAfterRemove.ts`), the data hooks, the pure rules in `model.ts`, the rules of mentions in `mentions.ts`, the part of the history that the page keeps in `history.ts`, the page reads in `pager.ts`, the last list of each room in `roomCache.ts`, the drafts in `drafts.ts`, the sends whose message the room has in `settle.ts`, the sync of the open room in `sync.ts`, and the texts and the buttons of a member request and of a share request (`memberRequests.ts`, `shareRequests.ts`, `RequestActions.tsx`) |
| [`src/features/public/`](src/features/public/) | The page of a public doc or a public sheet, for a visitor who is not signed in, and its reads of the public routes |
| [`src/features/people/`](src/features/people/) | The profile page of a person or an agent |
| [`src/features/settings/`](src/features/settings/) | Settings, its side navigation, the password, passkey and two-step verification cards, the TOTP setup panel, the API token manager with the lifetime of a token (`ttl.ts`), the event check boxes, the webhook list of one target, and the one-time secret dialog |
| [`src/lib/`](src/lib/) | The API client, the router, the dialog, the select, toasts, icons (with the Iconoir files in `iconoir/`), the appearance, format helpers, the names of the kinds of principals (`principalKind.ts`), the hook for the people and agents of the organization, the page chunks with the reload after a deploy, the upload of a file to Drive (`upload.ts`), the limit of the uploads and the small pictures that run at the same time (`limiter.ts`), the loads that run one at a time (`latestLoad.ts`), and the small picture of a picture or a video (`filePreview.ts`) |
| [`src/styles.css`](src/styles.css) | Plain CSS with custom properties. The `dark` class on `<html>` selects the dark colors. See [Design](#design) |
| [`test/`](test/) | Vitest tests for the pure modules: routes, view queries, label rows, compose, rich text, editor commands, actions and shortcuts, the Drive rules, the Docs schema, commands, live changes and images, the Sheets cells, clipboard text, formats, Σ formulas and save queue, the message list rules, the mentions, the room sync and the files of a new message of Chat, the upload in parts, the limit of the uploads, the upload queue of Drive and the small pictures, the first values of the OAuth approval page, the icons and the appearance rules |

## Commands

Run these from the repository root.

```sh
pnpm --filter @asterra/web dev          # Vite dev server. It sends /api, /auth and /mcp to wrangler dev on port 8787
pnpm --filter @asterra/web build        # writes apps/web/dist
pnpm --filter @asterra/web typecheck    # also checks test/
pnpm build                              # the same build as above
npx vitest run --project web            # the tests in test/
```

The `web` Vitest project runs in Node, with no DOM. Thus the tests cover only modules that do not
need the DOM. The rich-text schema, the body conversions and the editor commands need no DOM, so
the tests run them on real ProseMirror documents and editor states. The label query test uses the real search parser of dock
([`apps/dock/src/mail/search.ts`](../dock/src/mail/search.ts)), so a quoted label name must parse
back to the same name.

Start `pnpm --filter @asterra/dock dev` in a second terminal for the API.

## Security rules

- **No HTML from data in the page DOM.** The app never uses `dangerouslySetInnerHTML` or
  `innerHTML`. React escapes all text.
- **The composer editor holds only its schema.** ProseMirror parses pasted and dropped HTML in a
  detached document (`document.implementation.createHTMLDocument`), which loads nothing and runs
  nothing. Only the nodes and marks of the schema in
  [`richText.ts`](src/features/mail/richText.ts) come into the editor: paragraphs, line breaks,
  lists, quotes, bold, italic, underline, strikethrough and links. Images, scripts, frames, styles
  and other attributes are dropped. A link must be an absolute `http`, `https` or `mailto` URL. A
  paste with nothing to parse, for example only an image, is stopped, so ProseMirror never uses its
  fallback that lets the browser paste into a live element.
- **The sent HTML is made from the document, not from the DOM.** `docToHtml` writes only the tags
  of the schema, escapes each text and attribute value, and leaves out a link that is not safe.
- **Message HTML goes only into a sandboxed iframe.** The server sanitizes the HTML. The app puts it
  in `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox" srcdoc="…">`. Never add
  `allow-scripts` or `allow-same-origin`. The frame has an opaque origin and runs no script.
- **The frame document has its own CSP.** The srcdoc starts with
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:">`
  and `<base target="_blank">`. The frame loads nothing from the network, and links open in a new tab.
- **The frame has a fixed height.** The app cannot measure a frame with an opaque origin. It sets a
  height from an estimate of the HTML source, at most 60vh, and the frame scrolls. The estimate
  reads the source in one pass with no backtracking regex, so hostile HTML cannot freeze the tab.
- **The frame keeps a word of a table cell on one line.** The style of the frame document uses
  `overflow-wrap:break-word`. A word breaks only when it is wider than its line. Do not use
  `overflow-wrap:anywhere`: a table column then shows one character on each line. A word that is
  wider than its table makes the table wider, and the frame scrolls.
- **Attachments download as `application/octet-stream`.** The app gets the content with
  `mail.get_attachment`, makes a Blob of type `application/octet-stream` and clicks a temporary
  `<a download>`. It never uses the type that the sender gave, and it never opens a file in the page.
  Only content that the app made gets a different type: the Markdown of a doc is `text/markdown`,
  which no browser runs.
- **A chat message is data, never HTML.** The body of a message is a tree of nodes, and the app
  makes one React element for each node of the schema (`MessageBody.tsx`). The text of each node is
  a text node. A node that the schema does not have shows nothing. It never uses `innerHTML`.
  - A link comes from a `link` mark, whose URL the server checks: http, https or mailto only. It
    opens in a new tab with `rel="noopener noreferrer nofollow"`.
  - A mention of a principal in the directory is a link to the profile: the app makes the path from
    the id of that principal, never from the text. A mention in code stays code.
  - A URL in plain text stays text.
- **A file never runs on the origin.** The app shows a file of a message or of Drive only from its
  `/dl/` path. The server sends it inline only for a raster picture or a video that it found in the
  bytes, and each other file as an attachment. The app puts a file only into `<img>`, `<video>` or
  `<a download>`, never into a frame.
- **A link preview is data.** Its title, description and site are text nodes. Its picture comes from
  the server, so the site of the link never sees a reader. Only an http or https address gets a link.
- **External content is marked.** External mail shows the sender notice. The server
  blocks remote images, and the app shows "Remote images are hidden to protect your privacy".
- **The CSP is in [`public/_headers`](public/_headers).** It allows no inline script, no `eval`, and
  no external font or CDN. `connect-src 'self'` keeps each call on the dock host. `media-src 'self'
  blob:` lets the browser load a video file that the person selected (a `blob:` address), to draw the
  small picture of the video before the upload.
- **Screen capture is for this origin only.** `getDisplayMedia` needs the `display-capture` permission, and its
  default is `self`. The headers do not change it. A screenshot and a recording show in the feedback dialog as
  `blob:` addresses, which `img-src` and `media-src` allow.
- **Zod runs without `eval`.** `@asterra/contracts` turns on Zod's `jitless` mode before it makes a
  schema ([`packages/contracts/src/zod.ts`](../../packages/contracts/src/zod.ts)), so Zod never tests
  `new Function`, and the CSP reports no violation.
- **The app never sees a credential after sign-in.** The session cookie is HttpOnly. The app does
  not keep the password or the TOTP code after the sign-in.
- **The saved data of offline mode is ciphertext.** Each saved answer is AES-GCM ciphertext under the key of the
  Rust core ([Offline mode](#offline-mode)). The record names and the meta hold HMAC names, not ids. The wrapper
  removes `signin_code` before it saves. A saved answer keeps its `untrusted` marks, and the page shows it by the
  same code as a live answer, so the rules above apply to it too.

## Feedback

The feedback dialog ([`src/features/feedback/`](src/features/feedback/)) lets a person report a bug or send an
idea. Each report goes to the public website as a post ([`feedback`](../dock/src/feedback/README.md)). After a
human check on the website and the approval of a maintainer, visitors vote it up or down.

- The shell calls `feedback.get_status` one time ([`useFeedbackStatus.ts`](src/features/feedback/useFeedbackStatus.ts)).
  The rail shows **Feedback** only when the answer has `can_submit: true`.
- The dialog is a separate chunk. It loads when the person opens it the first time. The draft stays while the
  dialog is closed, also after a capture.
- The dialog has the kind (Bug or Idea), a title, a description, attachments, the identity choices, a preview of
  the post, and a confirmation. A warning names the public page of the website (`site_url`).
- **Screenshot** asks the browser for a screen, a window or a tab (`getDisplayMedia`, no audio), closes the dialog,
  takes one frame, and opens the dialog again. A frame wider than 1,920 pixels is made smaller. The file is a PNG,
  or a JPEG when the PNG is over 10 MiB.
- **Record screen** records with `MediaRecorder` (WebM, or MP4 in Safari, 1 Mbit/s, no audio). The dialog closes,
  and a small indicator at the bottom right shows the time and a **Stop** button. The recording stops at 60
  seconds, before 9 MiB, at **Stop**, or when the person stops the share in the browser. A screen reader gets one
  status text that does not change, not the clock.
- When the widget goes (a sign-out, or an admin turns feedback off), the recording and the share of the screen
  stop. An error at the start of a recording also stops the share.
- **Add a file**, a paste and a drop add PNG, JPEG and WebP images, and WebM and MP4 videos. The draft gets each
  file before its upload starts, so many files in one drop stop at the limit of 5 (`withAttachment`).
- A browser without `getDisplayMedia`, such as most phones, shows no capture buttons. A file and a paste still
  work. A cancelled share picker shows no error.
- Each attachment uploads at once (`feedback.upload_attachment`). **Remove** deletes it on the server
  (`feedback.delete_attachment`), so its public address stops. If the person removes an attachment or discards the
  draft during an upload, the dialog deletes the file when the upload ends.
- The post shows the name of the person by default. It never has the address. The browser line is on by
  default. The page kind and the version are always in the post. The host, the report id and the browser go only
  to the maintainers.
- The preview uses `buildFeedbackPost` of `packages/contracts`, the function of the server, so it is the exact
  post. `previewText` shows it in two parts: what is public after approval, and what only the maintainers see. **Send** stays off until the person confirms that the report shows no private data. A new attachment
  clears the confirmation. While **Send** is off, a line above the buttons gives the reason, and the button names
  that line with `aria-describedby`.
- One idempotency key for each draft makes one post after a second click or a retry. After the send, the
  dialog tells the person to do one more step, with **Open the website** (`confirm_url`, a new tab) and the time
  when the link stops. On that page, the person completes the human check and sends the post for review.
- [`model.ts`](src/features/feedback/model.ts) has the pure parts, which `test/feedback.test.ts` checks.
  [`capture.ts`](src/features/feedback/capture.ts) has the browser calls.

## Offline mode

Offline mode of the Asterra app (phases 4 and 5 of the [plan](../client/README.md#offline-mode)) lets the app open
a workspace with no network, and shows the data that it saved. The code is in [`src/offline/`](src/offline/). It runs only when the native bridge
exists. A browser does not change: [`offlineMode()`](src/offline/mode.ts) is null there.

At each start of the page, `removeOfflineLeftovers` of `mode.ts` runs. In a browser, and in the app with a state of
the core that is not `on`, it removes a service worker at the root scope and each cache `asterra-app:`. A script
attack can put them there. It creates nothing. In a locked app, the core gives no state, so nothing changes.

**When it is on.** Each of these must be true:

1. The page runs in the app, so the bridge exists.
2. An admin set `"app"` in **Admin › General** (`directory.get_offline_settings`).
3. The person turned it on for this device in **Settings › Account**
   ([`OfflineDevice.tsx`](src/features/settings/OfflineDevice.tsx)). The Rust core keeps that choice, with the
   principal and the key. Its state is then `on`.

The web app does not read the capability `offline` of `/.well-known/asterra`. The instance serves this web app,
so the build knows that the instance has the feature.

**The sync.** [`useOfflineMode.ts`](src/offline/useOfflineMode.ts) reads the setting at the start, at each `hello`
of the events socket and after an unlock.

- With `"off"`, it removes the service worker, its caches and the saved records, and sets `off` in the core.
- With a state that is not `on` for the person of the session, it does the same. A page that starts in a locked
  app cannot do this at the start, because the core gives it no state. The sync after the unlock does it.
- In a locked app, the core gives no state, and the sync changes nothing.
- With `"app"` and the state `on` for the same person, it reads `account.whoami` again. A different person stops
  the sync. It sends `until` to the core: `session_ends_at`, or now plus 30 days when that is null. It then saves
  the start record, opens the saved data, registers the service worker and asks it to keep the build of the
  server. After the sync, the [data sync](#the-saved-data) runs.
- The sync also runs each 5 minutes while the window shows.
- The web app does not use the state `closing`. A turn off, the setting `"off"`, a sign-out, a setup and a different
  person each remove the data and set `off` at once.
- The changes of offline mode run one at a time (`inOrder` in `mode.ts`). Thus a sync that read `off` cannot
  remove the files of a turn-on that started later.
- A sign-out and a setup (`removeAll`) also do not wait for a sync. They count an end, close the saved data,
  delete the records and set `off` in the core at once. The removal of the service worker then waits in the order.
  A sync that reads `account.whoami` of a different person removes the data and the key of the first person.
- The end of a session (`sessionEnded`) does not wait in that order, because a sync can wait minutes for the
  service worker. It counts the end, then deletes the records. A sync that started before the end does not
  write the start record, or deletes the record after its write.
- A webview with no service worker cannot keep the app, for example iOS without App-Bound Domains. The turn-on
  makes no key there. The settings show "This device does not support offline mode."

**The build list.** [`build/offlinePlugin.ts`](build/offlinePlugin.ts) runs after the Vite build. It writes:

- `dist/offline-sw.js`: the service worker ([`sw.ts`](src/offline/sw.ts)), as one script with no import.
- `dist/asterra-build.json`: the SHA-256 of each file under `/assets/`, and the build id. The build id is the
  path of the entry script, which has a hash in its name ([`buildManifest.ts`](src/offline/buildManifest.ts)).

**The service worker.** [`worker.ts`](src/offline/worker.ts) has the logic. Its scope is `/`. The worker of chat
push keeps its own scope.

- It answers only a `GET` request of its own origin: a navigation to a path of the web app, or a file under
  `/assets/`. It never answers a path that the Worker owns (`isWorkerPath` of `@asterra/contracts/app-paths`).
- It keeps one cache for each build, `asterra-app:<build>`. It keeps a file only when its bytes match the hash
  of the list. The list goes in last, as the mark of a complete build.
- Each sync examines each kept file against the list of the server again, and downloads a file with a wrong
  hash again. It writes the page and the mark again. A script of the page can write to a cache, so a mark from
  an earlier sync does not make a build complete. A build with a wrong or missing file loses its mark.
- A request for a file under `/assets/` asks the network first, as a navigation does. The file of the server
  goes to the page each time the server gives it. The names of these files do not change, so the HTTP cache of
  the webview still answers them fast.
- The worker gives a kept file only in these cases: a network failure, no answer in 3 s, an error status, or an
  answer with the type `text/html`. The dock answers a request for a removed file with the page of the app, so
  the last case is a file that the server removed. An open page of an older build then gets its kept file.
- A kept file comes only from a complete build that has the file in its list. With no such file, the answer of
  the network goes to the page.
- A script of the page can write a cache, a mark and a list. Thus a kept file is not proof of its bytes, and
  the worker does not answer from a cache while the server gives the file. With the network, a browser always
  gets the page and the entry script of the server, so the removal at the start runs. With no network, a cache
  that a script changed can still run ([threat model](../client/README.md#threat-model)).
- A kept file has the response headers of the instance, without `content-encoding`, `content-length` and
  `transfer-encoding`. The kept bytes are decoded, so those headers do not describe them.
- It keeps the page `/` with the response headers of the instance. The list has no hash of the page. The worker
  accepts a page when its entry script is the build id of the list.
- A navigation asks the network first. With no answer in 3 s, or a network failure, the worker gives the page
  of the newest complete build.
- After a new build is complete, the worker deletes each other build. It keeps the build of the page that asks.

**The start with no network.** [`boot.ts`](src/features/auth/boot.ts) runs the setup status and
`account.whoami`. While the state is `on`, each call waits 8 s at most.

- When the server does not answer, the page reads the start record. The record has the answer of
  `account.whoami` and the time of the last sync. The page shows the full shell with the offline banner
  ([`OfflineBanner.tsx`](src/offline/OfflineBanner.tsx)): "You are offline. Last sync: …". Mail, Chat, Calendar,
  Drive, Docs and Sheets show from the saved data. Each other page shows
  [`NotAvailableOffline.tsx`](src/shell/NotAvailableOffline.tsx): the person, "Not available offline",
  **Try again** and **Workspaces**.
- The page asks the server again on `online`, on the focus of the window and each 30 s. The first answer of the
  server does the real checks.
- A `401` deletes the saved records before the sign-in page shows. The state and the key stay for the same
  person.
- After a sign-in as a different person, the page deletes everything and sets `off` before a page shows.
- A page that starts in a locked app reads no saved record. It loads again after `asterra-native-lock`.

**The start record.** [`store.ts`](src/offline/store.ts) keeps the record `start` in the IndexedDB database
`asterra-offline`, store `records`. The record is AES-GCM ciphertext under the key of the core, with a random IV.
The name of the record is the additional data. The page imports the key as not extractable.

**New versions.** [`versionWatch.ts`](src/lib/versionWatch.ts) runs while offline mode is on. It compares the
entry script of the page with the entry script of `/` on the server. `useOfflineMode` reads "on" from the
shared status ([`status.ts`](src/offline/status.ts)), so a turn-on or a turn-off in the settings starts or stops
the rules at once.

- It checks at the start, on `online`, on the focus of the window and at each `hello` of the events socket.
- A hidden window with no open work loads the new build. Each other window shows "New version available" with
  **Reload** ([`NewVersionBanner.tsx`](src/shell/NewVersionBanner.tsx)).
- A window that becomes hidden applies the rule again.
- On a new build, the page asks the service worker to keep its files next to the files of the open build.
- A window loads again by itself only after the device has each file of the new build. Before that, a load on a
  slow network can give the saved page of the old build, which finds the new build and loads again. While the
  device does not have the new build, each check asks the service worker again.

**Open work.** [`openWork.ts`](src/lib/openWork.ts) is the one list of open work of a window. Each feature
reports its open work:

| Kind | Reporter |
| --- | --- |
| `composer` | The mail composer and the reply box with text ([`Composer.tsx`](src/features/mail/Composer.tsx), [`FocusReply.tsx`](src/features/mail/FocusReply.tsx)) |
| `save` | A change that is not saved in the mailbox settings, a doc or a sheet ([`MailboxSettings.tsx`](src/features/mail/MailboxSettings.tsx), [`DocPage.tsx`](src/features/docs/DocPage.tsx), [`SheetPage.tsx`](src/features/sheets/SheetPage.tsx)) |
| `upload` | An upload in progress ([`upload.ts`](src/lib/upload.ts)) |
| `meet_call` | A call of Meet ([`CallView.tsx`](src/features/meet/CallView.tsx)) |
| `outbox_send` | A message of the chat outbox in a send ([`outbox.ts`](src/features/chat/outbox.ts)) |

### The saved data

Phase 5 keeps the answers of the read operations. The code is in [`saved.ts`](src/offline/saved.ts),
[`savedOperations.ts`](src/offline/savedOperations.ts), [`calendarRecord.ts`](src/offline/calendarRecord.ts) and
[`dataSync.ts`](src/offline/dataSync.ts). [Phase 5 as built](../client/README.md#phase-5-as-built) has the
decisions.

**The store.** The database `asterra-offline` has the version 2, with two stores.

- `records`: one record for each operation and canonical input. The name is a base64url HMAC-SHA-256 of the
  operation and the input. The HMAC key comes from the key of the core with HKDF (info
  `asterra-offline names v1`). The value is AES-GCM ciphertext of `{ v, op, input, at, answer }`. A read checks
  the operation and the input again after the decryption.
- `meta`: for each saved answer, the time, the size, the family (`mail`, `chat`, `calendar`, `drive` or
  `people`) and the operation. The group (the mailbox, the room, the calendar or the space), the thread and the
  version tag of a thread are HMAC names. The record `sync` and the start record have no meta.
- The store opens only with the key of the core and the principal of the session (`open` in `mode.ts`). Each
  removal closes it first. A write checks that the store has the same key before it puts.

**The wrapper.** `api.call` of [`api.ts`](src/lib/api.ts) is the typed client in the wrapper of `saved.ts`.

- With the store closed, the wrapper does nothing. Thus a browser does not change.
- It saves the answer of each operation in `SAVED_OPERATIONS`, when the rule accepts the input. A search and a
  list with a filter are not saved. It removes `signin_code` of `mail.list_threads`.
- After a network failure (a `TypeError`), it gives the saved answer with a mark (`savedAt`). With no saved
  answer, it throws `NotSaved`: "Not available offline. This is not saved on this device."
- It never gives a saved answer after an error answer of the server.
- `forbidden` and `not_found` delete the saved record. For a room or a mailbox, the rule can delete the group.
- A new list of mailboxes, rooms or shared calendars deletes the group of each one that left the list. A mailbox
  with no `mail.read` counts as gone.
- It does not keep the fields of a principal that a role gives (`description`, `created_by`, `mail_approval`, `suggestion_accept`).
- While the connection is down ([`connection.ts`](src/offline/connection.ts)), it gives the saved answer first.
- Before each saved answer, it asks the core for the state (`openSaved` in `mode.ts`). The core deletes the key at
  its end, also while the page stays open with no network. A key that ended closes the store. A locked app gives no
  saved answer, and the store stays open for the unlock.
- An operation that is not read-only throws `NeedsConnection` after a network failure: "This needs a
  connection." `chat.post_message` keeps its `TypeError`, so the chat outbox keeps the message.
  `errorMessage` shows the two messages.
- The calendar keeps one record for each calendar, with the entries by their occurrence key and the ranges that
  it covers. The record has one time zone: a read in a different zone replaces it. Each range keeps the time of
  its last read. The pages of one read go in together, after the last page.
- An equal answer of a polled operation (`mail.get_profile`, `chat.list_rooms`) is not written again in 5 minutes.

**The data sync.** `dataSync.ts` loads after each sync of offline mode. It runs one time at most at a time.

1. It applies the limits (`OFFLINE_LIMITS` in [`limits.ts`](src/offline/limits.ts)). When they remove a saved
   record of mail, each mailbox reads its threads again in this run.
2. Mail: up to 10 mailboxes that the person can read (the scope `mail.read`). For each, when the profile version changed and 5 minutes passed: the labels, the
   splits, the inbox up to 500 threads and 30 days, and each thread with a new version tag, 100 at most in one
   run. Then each saved thread that no saved list names goes.
3. Chat: each page of the rooms that the person joined. For the first 20 rooms, the last 100 messages, then the
   changes with `changed_after`. A reply that is only in its thread is not in that feed, but it changes the
   version of its first message. So a changed message deletes the saved replies of its thread only. Each saved
   reply record has the HMAC name of its first message as its `ref`. A new page of the room that the open page
   saves also deletes the replies of each message with a new version.
4. Calendar: 4 weeks back to 12 weeks ahead, from midnights in the zone of the page, with each whole week at the
   two ends. It reads the window again when `calendar.list_changes` gives a
   change.
5. It writes the state of the sync (the record `sync`).

An error answer of the server ends only the read of that mailbox, or of that family (mail, chat or calendar). A
network failure ends the run. The run uses no saved answer: a saved answer from the wrapper also ends the run.

**The pages.** A page with a saved answer shows the saved mark ([`SavedMark.tsx`](src/offline/SavedMark.tsx)):
"Saved · <time>". When the network comes back, it reads again (`useReloadWhenBack`).

- Mail does not mark a saved thread as read.
- When the network comes back, a saved doc, sheet or Drive list loads again in full, not with a quiet refresh. So
  `forbidden` or `not_found` shows the error, and the saved copy does not stay on the screen.
- Docs and Sheets open a saved copy as a viewer ([`savedCopy.ts`](src/features/drive/savedCopy.ts)), with
  "This is a saved copy. You cannot change it with no connection." A saved answer after a live answer does not
  replace the live one.
- While the connection is down, the web app asks the server again each 30 s, on `online` and on the focus of the
  window.


## Data inventory

| Where | Key | What |
| --- | --- | --- |
| Session change | Browser local storage, `asterra-session-changed` | A fresh random value signals other tabs to load the current account after sign-in or sign-out. It holds no credential. |
| Service worker | `/chat-push/<principal id>/` | The browser holds a push subscription for the person who enabled this device. A sign-out or an account change removes the previous registration and its notifications. |
| `localStorage` | `soldock:appearance` | The Appearance choice: `light`, `dark` or `system`. A display setting of this browser. It is not on the server |
| IndexedDB | Database `soldock-chat`, store `outbox`, one record for each message, with the key of its send | The chat messages of the signed-in person that wait for the server: the body and its text, the files (the ids, the names, the types and the sizes of files in the drive of the person), the room, the person, the time and the state of the send. A record goes away when the room has the message, and when the person removes the message |
| `localStorage` | `soldock:chat-drafts:` and the id of the person | The chat drafts of the signed-in person: for each room and each thread (key `<room id>/<first message id>`), the body in the box and the time of its last change. 100 drafts at most. A draft goes away when the person sends it, and when the box is empty |
| `localStorage` | `soldock:chat-emoji:` and the id of the person | The counts of the reactions of the signed-in person: for each emoji, the number of uses and the time of the last use. 50 emoji at most. It gives the quick reactions of a message |
| `localStorage` | `soldock:mail-labels:`, the id of the person, `:` and the id of the mailbox (`own` for the own mailbox) | The labels that the signed-in person collapsed in the sidebar of Mail: the full paths of the collapsed rows. The open or closed Labels section is a mail setting on the server, not in this key |
| `localStorage` | `asterra.meet.devices.` and the id of the person, or `guest` | The microphone and the camera that the person selected for Meet: the device id and the name of each device. A setting of this browser. It is not on the server |
| Service worker | `/offline-sw.js`, scope `/` | Only in the Asterra app with [offline mode](#offline-mode) on. It answers a page of the app and a file under `/assets/` from its caches when the server does not answer |
| Cache Storage | `asterra-app:` and the build id | Only in the Asterra app with offline mode on. The files of one build of the web app, the page `/` with its response headers, and the file list as the mark of a complete build. No content of a person and no credential |
| IndexedDB | Database `asterra-offline`, store `records`, record `start` | Only in the Asterra app with offline mode on. The answer of `account.whoami` and the time of the last sync, as AES-GCM ciphertext under the key of the Rust core |
| IndexedDB | Database `asterra-offline` (version 2), store `records`, HMAC names, and the record `sync` | Only in the Asterra app with offline mode on. The [saved data](#the-saved-data): the answers of the read operations in the list, and the state of the sync, as AES-GCM ciphertext under the key of the Rust core. The limits of `OFFLINE_LIMITS` apply |
| IndexedDB | Database `asterra-offline`, store `meta`, one entry for each saved answer | Only in the Asterra app with offline mode on. The time, the size, the family and the operation of each saved answer, with HMAC names for its group, its thread and its version tag. No content |

- The store has the messages of one person at most. A sign-out, the end of the session, and a
  sign-in as a different person remove the records of the person from before. This runs also when
  the Chat page did not load.
- Known limit: when a session ends while no tab is open, the records stay in the browser until the
  next sign-in. A sign-in as the same person shows them again. A sign-in as a different person
  removes them.
- A browser without IndexedDB, or that refuses it, keeps the messages in the memory of the page
  only, as before.
- The collapsed labels of Mail go away at the same times as the drafts, because they contain label
  names. A browser that refuses `localStorage` keeps them in the memory of the page only.
- The choice of the microphone and the camera stays at a sign-out. It names only devices of this browser, which each
  person of the browser can list. So the next sign-in of that person finds the choice again.
- The counts of the emoji go away at the same times as the drafts. A reaction answer that arrives
  after a sign-out does not write the counts again.
- The drafts follow the same rule: a sign-out, the end of the session, and a sign-in as a
  different person remove the drafts of the person from before. A browser that refuses
  `localStorage`, or a write to it, keeps the drafts in the memory of the page only.
- A session can end while the page is closed. The page then starts with nobody signed in, and
  removes the messages that wait and the drafts at that time (`show` in `App.tsx`).

- Offline mode removes its service worker, its caches and its records when the setting is `"off"`, when the
  person turns it off, at a sign-out, at a setup and at a sign-in as a different person. A `401` removes the
  records only. Without the key of the core, a record is not readable.
- A sign-out removes them also when the server does not answer (`signOutSession` in `boot.ts`). The session
  then stays, and the app stays signed in.
- While offline mode is off, the page does not open the database `asterra-offline`, so the browser does not
  create it. This uses `indexedDB.databases()`. A webview without that function opens the database to clear it.

The app keeps no other data in `localStorage`, `sessionStorage` or IndexedDB. All other state comes
from the operations.

Offline mode has no outbox for changes. A change with no network needs a connection
([plan](../client/README.md#offline-mode)).

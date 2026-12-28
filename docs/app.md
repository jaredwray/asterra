# The Asterra app

> Status: **first draft**. The app is a preview. The desktop files have no signature of Apple or Microsoft yet,
> and the app is not in a store.

The Asterra app is one app for each Asterra workspace that you are a member of. It runs on macOS, Windows,
Linux, iOS and Android. Each workspace in the app is the same web app that a browser shows. The app adds a list
of workspaces, an app lock and desktop notifications.

The design is in [`apps/client/README.md`](../apps/client/README.md). The release steps for a maintainer are in
[Self-hosting › The Asterra app](self-hosting.md#the-asterra-app).

## Install the app

- **macOS, Windows and Linux.** Get the file for your computer from the download page of the website
  (`/download`). The page gives the SHA-256 of each file, and the steps that open a file with no signature.
- **iOS and Android.** The project has no public store release yet. A maintainer sends test builds through
  TestFlight and the internal test track of Google Play.

The desktop app needs macOS 14 or later, Windows 10 or later, or a Linux system that installs a `.deb` or an
`.rpm` file. The phone app needs iOS 17 or later, or Android 7 or later.

## Add a workspace

1. Select **Add workspace**.
2. Type the hostname of the workspace, for example `work.example.com`. Do not type a path or a port.
3. Select **Continue**. The app connects only with `https`. It reads `/.well-known/asterra` of the host to make
   sure that the host is an Asterra workspace.
4. If the host sends the app to a different hostname, the app shows both hostnames. Add the workspace only if
   the second hostname is correct.
5. Optional: type a nickname of 40 characters or less.
6. Select **Add workspace**. The app opens the workspace.
7. Sign in with your password and, if you use it, two-step verification. The app does not have passkeys.

The app keeps at most 32 workspaces. The app does not read or keep your password. Your session stays in the
storage of the workspace on the device, as in a browser.

- **Do not put a hostname in a nickname** if a different workspace must not see it. On the desktop, each
  workspace shows the nicknames of the other workspaces in its rail.
- **Remove** closes the workspace on this device and deletes its cookies, so the host asks for sign-in again.
  On the desktop, it also deletes the local data of the workspace. On a phone, other local data of the web app
  stays on the device. The workspace and your account on the server do not change.

## Move between workspaces

- **Desktop.** With two or more workspaces, each workspace window shows a rail at its left side. Select an
  entry to show that workspace. Command (macOS) or Control + 1 to 9 selects an entry. The **+** button opens the
  list. A dot on an entry shows that the workspace has unread items.
- **Phone.** Open the account menu of the workspace and select **Workspaces**. The app goes back to the list.
- The tray icon on the desktop has **Open Asterra**, **Lock now** and **Quit Asterra**.

## The app lock

The lock is available on macOS, Windows, iOS and Android. It is not available on Linux.

1. Open **Settings** in the list of workspaces.
2. Select **Lock the app with a biometric or the device password**.
3. Select when the app locks: at once, or after 1, 5, 15 or 60 minutes in the background.
4. Select **Save settings**. The operating system asks you to confirm the change.

- The device must have a biometric (Face ID, Touch ID, a fingerprint or Windows Hello) to turn the lock on.
  Later, the password of the device also unlocks the app.
- While the app is locked, it shows no content of a workspace. On a phone, the app switcher shows a cover, and
  Android makes no screenshot of the app.
- A locked app starts locked. The desktop app still gets notifications before the first unlock.

**The limits of the lock.** The lock is a privacy screen. It is not encryption.

- The lock does not encrypt the session cookie or other data in the storage of a workspace. A person who can
  read the files of your user account on the device can read them, as they can read the data of a browser.
- On macOS and Windows, a notification that the app showed before the lock keeps its text in the notification
  center. The app cannot remove it there.
- Use the disk encryption and the screen lock of the device also.

## Notifications

The desktop app shows a native notification for a chat message that is for you, and for a calendar reminder.
Your notification settings in the workspace apply: the level of each room and the quiet hours. The app shows no
notification for a room that you have open and active.

- Each notification starts with the nickname or the hostname of its workspace. A click opens the message.
- An admin selects the text of the notifications in **Admin › Chat › Notification text**:
  - **Location only** (the default): the notification shows "New chat message" or "Event reminder".
  - **Sender and text**: the notification shows the sender and the start of the message, or the title of the
    event. The title of an event from outside the organization never shows.
- While the app is locked, each notification shows only "New notification". A click shows the lock screen
  first.
- The desktop notifications need no Web Push, and nothing leaves the workspace for them. They work only while
  the app runs. Keep **Keep the app in the tray when you close the last window** on, and turn on **Open
  Asterra when you sign in to the computer**.
- If the workspace is open in more than 20 tabs and windows, the oldest one loses its connection. The app then
  shows "Asterra is open in too many tabs, so this window gets no notifications", with **Try again**.
- **The phone app shows no notifications yet.** Mobile push is a later phase of the plan.

## Updates

The desktop app checks the website for a new version one time each day, when the build has the updater. It asks
before it installs. **Settings › Updates** turns the checks off, and selects the **Stable** or the **Preview**
channel. On a phone, the store updates the app.

## Offline mode

An admin can let people open a workspace in the app with no network. With no network, the app shows the mail, the
chat, the calendar, the docs and the sheets that it saved, with the mark "Saved" and the time of the last sync. A
saved doc or sheet is read-only, and a change shows "This needs a connection". Read
[Self-hosting › Offline mode of the Asterra app](self-hosting.md#offline-mode-of-the-asterra-app) for what
stays on a device.

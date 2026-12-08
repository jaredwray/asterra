---
title: "Restore a team mailbox, a shared drive or a room"
date: 2026-12-08
tag: New
---

`asterra restore` can now put back one team mailbox, one shared drive or one Chat room in a live instance.

- `--team-mailbox` takes the address or the id. The mail goes back to the backup, and the members stay as they are.
- `--shared-drive` takes the name or the id. The files, the docs, the sheets and the members go back to the backup.
- `--room` takes the name or the id. The messages, the settings and the members go back to the backup, and the call of the room ends.

Before the restore, the CLI writes a safety snapshot of that object, so you can undo the restore. A deleted shared drive or room still comes back only with a rebuild of the instance.

Read [Restore a team mailbox, a shared drive or a room](/docs/self-hosting/#restore-a-team-mailbox-a-shared-drive-or-a-room) for the steps.
